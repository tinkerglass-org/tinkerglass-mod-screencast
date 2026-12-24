// SPDX-License-Identifier: AGPL-3.0-or-later
#define _DEFAULT_SOURCE
#define _DARWIN_C_SOURCE
#include "record_pump.h"
#include "http_upgrade.h"
#include "pair_grant.h"
#include "portable/portable.h"
#include <assert.h>
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <unistd.h>

struct endpoint { int fd; unsigned blocked; const uint8_t *expected[3]; size_t lengths[3]; unsigned got; };
static void nb(int fd){int fl=fcntl(fd,F_GETFL);assert(fl>=0&&fcntl(fd,F_SETFL,fl|O_NONBLOCK)==0);}
static ssize_t recv_cb(wslay_event_context_ptr ctx,uint8_t *b,size_t n,int flags,void *user){
    struct endpoint *e=user;(void)flags;
    ssize_t got=recv(e->fd,b,n,0);
    if(got>0)return got;
    wslay_event_set_error(ctx,got<0&&(errno==EAGAIN||errno==EWOULDBLOCK||errno==EINTR)?WSLAY_ERR_WOULDBLOCK:WSLAY_ERR_CALLBACK_FAILURE);return -1;
}
static ssize_t send_cb(wslay_event_context_ptr ctx,const uint8_t *b,size_t n,int flags,void *user){
    struct endpoint *e=user;(void)flags;
    ssize_t sent=send(e->fd,b,n,0);
    if(sent>0)return sent;
    if(sent<0&&(errno==EAGAIN||errno==EWOULDBLOCK||errno==EINTR)){e->blocked++;wslay_event_set_error(ctx,WSLAY_ERR_WOULDBLOCK);}
    else wslay_event_set_error(ctx,WSLAY_ERR_CALLBACK_FAILURE);
    return -1;
}
static void message(wslay_event_context_ptr ctx,const struct wslay_event_on_msg_recv_arg *a,void *user){
    (void)ctx;struct endpoint *e=user;
    assert(a->opcode==WSLAY_BINARY_FRAME&&e->got<3);
    assert(a->msg_length==e->lengths[e->got]);
    assert(memcmp(a->msg,e->expected[e->got],a->msg_length)==0);e->got++;
}
static int mask_cb(wslay_event_context_ptr ctx,uint8_t *b,size_t n,void *u){
    (void)ctx;(void)u;memset(b,0x55,n);return 0; // never used to send app data; test client receives only.
}
static const struct wslay_event_callbacks callbacks={.recv_callback=recv_cb,.send_callback=send_cb,.genmask_callback=mask_cb,.on_msg_recv_callback=message};
static void put32(uint8_t *p,uint32_t n){p[0]=(uint8_t)(n>>24);p[1]=(uint8_t)(n>>16);p[2]=(uint8_t)(n>>8);p[3]=(uint8_t)n;}
static void socket_pairs(int f[2]){assert(socketpair(AF_UNIX,SOCK_STREAM,0,f)==0);for(int i=0;i<2;i++){int b=8192;nb(f[i]);assert(!setsockopt(f[i],SOL_SOCKET,SO_SNDBUF,&b,sizeof b));}}
static void args_test(void){
    char origin[65],alias[65];
    memcpy(origin,"https://",8);memset(origin+8,'a',47);memcpy(origin+55,".example",9);
    memset(alias,'a',57);memcpy(alias+57,".local",7);
    assert(strlen(origin)==63&&tg_ws_origin_valid(origin,false));
    assert(strlen(alias)==63&&tg_ws_alias_valid(alias));
    memmove(origin+9,origin+8,56);origin[8]='b';
    memmove(alias+1,alias,64);alias[0]='b';
    assert(strlen(origin)==64&&!tg_ws_origin_valid(origin,false));
    assert(strlen(alias)==64&&!tg_ws_alias_valid(alias));
}
static void grant_test(void){
    struct tg_ws_pair_grant *g=mmap(NULL,sizeof *g,PROT_READ|PROT_WRITE,MAP_SHARED|MAP_ANONYMOUS,-1,0);assert(g!=MAP_FAILED);
    uint8_t token[32],digest[32];assert(tg_ws_random_token(token)&&tg_ws_token_digest(token,digest));
    assert(tg_ws_grant_init_digest(g,digest,1000));assert(!tg_ws_token_equal(g->digest,token));
    int go[2];assert(!pipe(go));
    pid_t children[2];
    for(int i=0;i<2;i++){
        children[i]=fork();assert(children[i]>=0);
        if(!children[i]){close(go[1]);char b;assert(read(go[0],&b,1)==1);close(go[0]);_exit(tg_ws_grant_consume(g,token,500)?0:1);}
    }
    close(go[0]);assert(write(go[1],"xx",2)==2);close(go[1]);int wins=0;
    for(int i=0;i<2;i++){int st;assert(waitpid(children[i],&st,0)==children[i]&&WIFEXITED(st));wins+=WEXITSTATUS(st)==0;}
    assert(wins==1&&atomic_load(&g->state)==TG_WS_GRANT_USED);
    assert(!tg_ws_grant_consume(g,token,600));
    assert(!munmap(g,sizeof *g));
    struct tg_ws_pair_grant z;assert(tg_ws_grant_init_digest(&z,digest,1000));
    uint8_t wrong[32];memcpy(wrong,token,32);wrong[0]^=1;
    for(int i=0;i<3;i++)assert(!tg_ws_grant_consume(&z,wrong,500));
    assert(atomic_load(&z.state)==TG_WS_GRANT_DISABLED&&!tg_ws_grant_consume(&z,token,500));
    assert(tg_ws_grant_init_digest(&z,digest,1000));assert(!tg_ws_grant_consume(&z,token,1000));
    assert(tg_ws_grant_init_digest(&z,digest,1000));tg_ws_grant_disable(&z);assert(!tg_ws_grant_consume(&z,token,500));
    tg_ws_clear(&z,sizeof z);tg_ws_clear(token,sizeof token);tg_ws_clear(digest,sizeof digest);
}
static void stream_test(void){
    int raw[2],wire[2];socket_pairs(raw);socket_pairs(wire);
    const size_t a=32,b=TG_WS_MAX_RECORD,c=8,total=a+b+c;
    uint8_t *bytes=malloc(total);assert(bytes);
    for(size_t i=0;i<total;i++)bytes[i]=(uint8_t)(i%251);
    put32(bytes,28);memcpy(bytes+4,"INFO",4);
    put32(bytes+a,(uint32_t)b-4);memcpy(bytes+a+4,"FRAM",4);
    put32(bytes+a+b,4);memcpy(bytes+a+b+4,"DONE",4);
    struct endpoint tx={.fd=wire[0]},rx={.fd=wire[1],.expected={bytes,bytes+a,bytes+a+b},.lengths={a,b,c}};
    wslay_event_context_ptr ws,client;
    assert(!wslay_event_context_server_init(&ws,&callbacks,&tx));
    assert(!wslay_event_context_client_init(&client,&callbacks,&rx));
    wslay_event_config_set_max_recv_msg_length(client,TG_WS_MAX_RECORD);
    struct tg_ws_record_pump pump;tg_ws_record_pump_init(&pump,raw[1]);
    size_t sent=0;unsigned waiting=0;
    for(unsigned tick=1;tick<200000&&rx.got<3;tick++){
        if(sent<total){
            size_t chunk=sent<8?1u:8191u+(tick%7);
            if(chunk>total-sent)chunk=total-sent;
            ssize_t n=send(raw[0],bytes+sent,chunk,0);
            if(n>0)sent+=(size_t)n;
            else assert(errno==EAGAIN||errno==EWOULDBLOCK);
        }
        int r=tg_ws_record_pump_prepare(&pump,ws,tick);assert(r>=0);
        assert(wslay_event_get_queued_msg_count(ws)<=1);
        assert(!wslay_event_send(ws));
        waiting+=(unsigned)pump.waiting_source;
        // Deliberately pause the WS receiver while the raw TCP producer keeps offering data.
        if(tick>50)assert(!wslay_event_recv(client));
    }
    assert(rx.got==3&&sent==total);
    assert(tx.blocked>0&&waiting>0);
    assert(sizeof pump<=128);
    printf("relayed %zu largest bytes as one WS message; 3 records, pump state %zu bytes, blocked writes %u\n",b,sizeof pump,tx.blocked);
    wslay_event_context_free(ws);wslay_event_context_free(client);
    close(raw[0]);close(raw[1]);close(wire[0]);close(wire[1]);free(bytes);
}
static void malformed_test(void){
    int raw[2],wire[2];socket_pairs(raw);socket_pairs(wire);
    struct endpoint tx={.fd=wire[0]};
    wslay_event_context_ptr ws;assert(!wslay_event_context_server_init(&ws,&callbacks,&tx));
    struct tg_ws_record_pump pump;tg_ws_record_pump_init(&pump,raw[1]);
    uint8_t h[8]={0,0,0,0,'F','R','A','M'};put32(h,TG_WS_MAX_RECORD);
    assert(write(raw[0],h,8)==8);
    assert(tg_ws_record_pump_prepare(&pump,ws,100)==-1);
    tg_ws_record_pump_init(&pump,raw[1]);
    put32(h,28);memcpy(h+4,"INFO",4);
    assert(write(raw[0],h,4)==4);assert(tg_ws_record_pump_prepare(&pump,ws,100)==0);
    assert(!tg_ws_record_pump_expired(&pump,599,500));assert(tg_ws_record_pump_expired(&pump,600,500));
    assert(write(raw[0],h+4,4)==4);assert(tg_ws_record_pump_prepare(&pump,ws,100)==1);
    close(raw[0]);assert(wslay_event_send(ws)!=0);assert(pump.failed&&!pump.generated);
    wslay_event_context_free(ws);close(raw[1]);close(wire[0]);close(wire[1]);
    uint8_t helo[28]={0,0,0,24,'H','E','L','O',0,0,0,5};
    assert(tg_ws_client_record_valid(helo,sizeof helo,true));
    helo[19]=2;assert(!tg_ws_client_record_valid(helo,sizeof helo,true));
    assert(!tg_ws_client_record_valid(helo,sizeof helo,false));
    uint8_t quit[8]={0,0,0,4,'Q','U','I','T'};assert(tg_ws_client_record_valid(quit,sizeof quit,false));
}
int main(void){args_test();grant_test();stream_test();malformed_test();puts("socketpair record relay and process-shared grant checks ok");}
