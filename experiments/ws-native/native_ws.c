// SPDX-License-Identifier: AGPL-3.0-or-later
// Host proof only. No TinkerGlass SDK, device libraries, discovery, network bind argument or hardware access.
#define _POSIX_C_SOURCE 200809L
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <poll.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>
#include "portable/portable.h"
#include <wslay/wslay.h>
#include "http_upgrade.h"

enum { SLOTS=4, HTTP_CAP=4096, HEADER_COUNT=32, TOKEN_SIZE=32, MAX_IN=125,
       MAX_AU=1024*1024, MAX_FIXTURE=2*1024*1024, MAX_UNITS=120, MAX_QUEUE=MAX_AU+1024,
       RX_BUDGET=512, TX_BUDGET=8192, HANDSHAKE_MS=2000, STALL_MS=500, FPS=10 };
enum stage { HTTP_IN, HTTP_OUT, WAIT_PAIR, WAIT_HELO, STREAM, DRAIN, CLOSING };
struct unit { const uint8_t *p; size_t len; };
struct slot {
    int fd, id;
    enum stage state;
    bool upgraded, dead;
    uint64_t deadline, stall, next_frame, last_stat;
    unsigned io_budget;
    size_t http_n, out_n, out_at;
    uint8_t http[HTTP_CAP];
    char out[512];
    uint32_t seq, sent, bytes, min_frame, max_frame, keys;
    wslay_event_context_ptr ws;
};
static struct unit units[MAX_UNITS];
static size_t unit_count;
static uint8_t *fixture;
static atomic_int owner;
static uint8_t pair_secret[TOKEN_SIZE];
static bool pair_used, fault_stall;
static unsigned bad_pairs;
static uint64_t pair_until, session_ms=15000;
static char authority[32];
static const char *allowed_origin;
static volatile sig_atomic_t stopping;
static uint64_t now_ms(void) {
    struct timespec t;
    if (clock_gettime(CLOCK_MONOTONIC,&t)) abort();
    return (uint64_t)t.tv_sec*1000u + (uint64_t)t.tv_nsec/1000000u;
}
static void on_signal(int sig) { (void)sig; stopping=1; }
static uint32_t get32(const uint8_t *p) {
    return ((uint32_t)p[0]<<24)|((uint32_t)p[1]<<16)|((uint32_t)p[2]<<8)|p[3];
}
static void put32(uint8_t *p,uint32_t v) {
    p[0]=(uint8_t)(v>>24);p[1]=(uint8_t)(v>>16);p[2]=(uint8_t)(v>>8);p[3]=(uint8_t)v;
}
static void put64(uint8_t *p,uint64_t v){put32(p,(uint32_t)(v>>32));put32(p+4,(uint32_t)v);}
static bool nonblock(int fd) {
    int flags=fcntl(fd,F_GETFL,0);
    return flags>=0 && fcntl(fd,F_SETFL,flags|O_NONBLOCK)==0;
}
static bool claim(int id) {
    int none=0;
    if(!atomic_compare_exchange_strong(&owner,&none,id)) return false;
    printf("CLAIM %d\n",id);return true;
}
static void release(int id) {
    int mine=id;
    if(atomic_compare_exchange_strong(&owner,&mine,0)) printf("RELEASE %d owner=0\n",id);
}
static void disconnect(struct slot *s) {
    if(s->fd<0)return;
    release(s->id);
    if(s->ws)wslay_event_context_free(s->ws);
    close(s->fd);
    int id=s->id;
    memset(s,0,sizeof *s);s->fd=-1;s->id=id;
}
static bool queue_record(struct slot *s,const char tag[4],const uint8_t *body,size_t n) {
    if(n>MAX_AU+12 || wslay_event_get_queued_msg_count(s->ws)>=4 ||
       wslay_event_get_queued_msg_length(s->ws)+8+n>MAX_QUEUE) return false;
    uint8_t *p=malloc(8+n);if(!p)return false;
    put32(p,(uint32_t)n+4);memcpy(p+4,tag,4);if(n)memcpy(p+8,body,n);
    struct wslay_event_msg msg={.opcode=WSLAY_BINARY_FRAME,.msg=p,.msg_length=n+8};
    int r=wslay_event_queue_msg(s->ws,&msg);
    free(p);return r==0;
}
static void close_ws(struct slot *s,uint16_t code) {
    if(s->state==CLOSING)return;
    if(wslay_event_queue_close(s->ws,code,NULL,0)!=0){s->dead=true;return;}
    s->state=CLOSING;s->deadline=now_ms()+STALL_MS;
}
static void finish(struct slot *s,const char *reason) {
    if(!queue_record(s,"DONE",(const uint8_t*)reason,strlen(reason))){s->dead=true;return;}
    s->state=DRAIN;s->deadline=now_ms()+STALL_MS;
}
static ssize_t on_recv(wslay_event_context_ptr ctx,uint8_t *buf,size_t len,int flags,void *user) {
    struct slot *s=user;(void)flags;
    if(!s->io_budget){wslay_event_set_error(ctx,WSLAY_ERR_WOULDBLOCK);return -1;}
    if(len>s->io_budget)len=s->io_budget;
    ssize_t n=recv(s->fd,buf,len,0);
    if(n>0){s->io_budget-=(unsigned)n;return n;}
    wslay_event_set_error(ctx,n<0&&(errno==EAGAIN||errno==EWOULDBLOCK||errno==EINTR)?WSLAY_ERR_WOULDBLOCK:WSLAY_ERR_CALLBACK_FAILURE);
    return -1;
}
static ssize_t on_send(wslay_event_context_ptr ctx,const uint8_t *buf,size_t len,int flags,void *user) {
    struct slot *s=user;(void)flags;
    // Deterministic host-only fault injection, after the INFO and first frame have drained.
    if(!s->io_budget || (fault_stall && s->state==STREAM && s->seq>=2)){
        wslay_event_set_error(ctx,WSLAY_ERR_WOULDBLOCK);return -1;
    }
    if(len>s->io_budget)len=s->io_budget;
    ssize_t n=send(s->fd,buf,len,0);
    if(n>0){s->io_budget-=(unsigned)n;return n;}
    wslay_event_set_error(ctx,n<0&&(errno==EAGAIN||errno==EWOULDBLOCK||errno==EINTR)?WSLAY_ERR_WOULDBLOCK:WSLAY_ERR_CALLBACK_FAILURE);
    return -1;
}
static bool tag(const uint8_t *p,size_t n,const char *t,size_t length){
    return n==length && n>=8 && get32(p)==n-4 && memcmp(p+4,t,4)==0;
}
static void on_message(wslay_event_context_ptr ctx,const struct wslay_event_on_msg_recv_arg *a,void *user) {
    struct slot *s=user;(void)ctx;
    if(s->state==CLOSING||s->state==DRAIN||s->dead)return;
    if(a->opcode>=8)return; // library validates and handles WS ping, pong and close.
    const uint8_t *p=a->msg;size_t n=a->msg_length;
    if(a->opcode!=WSLAY_BINARY_FRAME||n<8||n>40||get32(p)!=n-4){close_ws(s,1008);return;}
    if(s->state==WAIT_PAIR) {
        if(!tag(p,n,"PAIR",40)||pair_used||now_ms()>=pair_until||bad_pairs>=3||
           !tg_ws_token_equal(p+8,pair_secret)){
            if(++bad_pairs>=3){pair_used=true;tg_ws_clear(pair_secret,sizeof pair_secret);}
            close_ws(s,1008);return;
        }
        pair_used=true;tg_ws_clear(pair_secret,sizeof pair_secret);
        if(!queue_record(s,"PAOK",NULL,0)){s->dead=true;return;}
        s->state=WAIT_HELO;s->deadline=now_ms()+HANDSHAKE_MS;return;
    }
    if(s->state==WAIT_HELO) {
        if(!tag(p,n,"HELO",28)||get32(p+8)!=5||
           (get32(p+16)!=0&&get32(p+16)!=1)||get32(p+20)!=0||get32(p+24)!=0){
            close_ws(s,1008);return;
        }
        if(!claim(s->id)){finish(s,"caster busy");return;}
        uint8_t info[24];put32(info,5);put32(info+4,get32(p+12));
        put32(info+8,320);put32(info+12,180);put32(info+16,FPS);put32(info+20,1);
        if(!queue_record(s,"INFO",info,sizeof info)){s->dead=true;return;}
        s->state=STREAM;s->last_stat=now_ms();s->next_frame=s->last_stat+100;
        s->deadline=s->last_stat+session_ms;s->min_frame=UINT32_MAX;return;
    }
    if(s->state==STREAM&&tag(p,n,"PING",16)) {
        uint8_t pong[16];memcpy(pong,p+8,8);put64(pong+8,now_ms()*1000);
        if(!queue_record(s,"PONG",pong,sizeof pong))s->dead=true;
    } else if(s->state==STREAM&&tag(p,n,"QUIT",8)) finish(s,"client quit");
    else close_ws(s,1008);
}
static const struct wslay_event_callbacks callbacks={
    .recv_callback=on_recv,.send_callback=on_send,.on_msg_recv_callback=on_message
};
static void enter_websocket(struct slot *s) {
    wslay_event_context_ptr ws=NULL;
    if(wslay_event_context_server_init(&ws,&callbacks,s)!=0){s->dead=true;return;}
    s->ws=ws;
    wslay_event_config_set_max_recv_msg_length(s->ws,MAX_IN);
    s->state=WAIT_PAIR;s->deadline=now_ms()+HANDSHAKE_MS;
}
static void answer_http(struct slot *s,bool ok,const char *accept) {
    int n=ok?snprintf(s->out,sizeof s->out,
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\nSec-WebSocket-Protocol: tg-screencast.v5\r\n\r\n",accept)
      :snprintf(s->out,sizeof s->out,"HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    if(n<0||(size_t)n>=sizeof s->out){s->dead=true;return;}
    s->upgraded=ok;s->out_n=(size_t)n;s->out_at=0;s->state=HTTP_OUT;s->deadline=now_ms()+STALL_MS;
}
static void parse_http(struct slot *s) {
    char accept[32];
    int result=tg_ws_http_upgrade((const char*)s->http,s->http_n,authority,NULL,allowed_origin,accept);
    if(result)answer_http(s,result>0,result>0?accept:NULL);
}
static void service_http(struct slot *s,short events) {
    if(s->state==HTTP_IN&&(events&POLLIN)){
        ssize_t n=recv(s->fd,s->http+s->http_n,HTTP_CAP-s->http_n,0);
        if(n>0){s->http_n+=(size_t)n;parse_http(s);}
        else if(n==0||!(errno==EAGAIN||errno==EWOULDBLOCK||errno==EINTR))s->dead=true;
    }
    if(s->state==HTTP_OUT&&(events&POLLOUT)){
        ssize_t n=send(s->fd,s->out+s->out_at,s->out_n-s->out_at,0);
        if(n>0){s->out_at+=(size_t)n;
            if(s->out_at==s->out_n){if(s->upgraded)enter_websocket(s);else s->dead=true;}
        }else if(n==0||!(errno==EAGAIN||errno==EWOULDBLOCK||errno==EINTR))s->dead=true;
    }
}
static void schedule_frame(struct slot *s,uint64_t now) {
    if(now<s->next_frame||wslay_event_want_write(s->ws))return;
    const struct unit *au=&units[s->seq%unit_count];
    uint8_t *body=malloc(12+au->len);if(!body){s->dead=true;return;}
    put64(body,now*1000);put32(body+8,s->seq);memcpy(body+12,au->p,au->len);
    bool ok=queue_record(s,"FRAM",body,12+au->len);free(body);
    if(!ok){s->dead=true;return;}
    s->seq++;s->sent++;s->bytes+=(uint32_t)au->len;
    if(au->len<s->min_frame)s->min_frame=(uint32_t)au->len;
    if(au->len>s->max_frame)s->max_frame=(uint32_t)au->len;
    // Count key pictures by detecting Annex B IDR NALs inside the supplied synthetic fixture.
    for(size_t i=2;i+1<au->len;i++)if(au->p[i]==1&&au->p[i-1]==0&&au->p[i-2]==0&&(au->p[i+1]&31)==5){s->keys++;break;}
    s->next_frame=now+100;
    if(now-s->last_stat>=1000){
        uint8_t st[52]={0};put64(st,now*1000);put32(st+8,(uint32_t)(now-s->last_stat));put32(st+12,s->sent);put32(st+16,s->sent);
        put32(st+28,s->bytes);put32(st+32,s->min_frame);put32(st+36,s->max_frame);put32(st+40,s->keys);
        if(!queue_record(s,"STAT",st,sizeof st))s->dead=true;
        s->last_stat=now;s->sent=s->bytes=s->max_frame=s->keys=0;s->min_frame=UINT32_MAX;
    }
}
static void service_ws(struct slot *s,short events,uint64_t now) {
    if((events&POLLIN)&&wslay_event_want_read(s->ws)){
        s->io_budget=RX_BUDGET;
        if(wslay_event_recv(s->ws)!=0){
            // The framing library may already have queued a protocol close. Flush it if
            // possible, but never emit another application record after a parser error.
            if(wslay_event_want_write(s->ws)){s->state=CLOSING;s->deadline=now+STALL_MS;}
            else s->dead=true;
        }
        if(wslay_event_get_queued_msg_count(s->ws)>8||wslay_event_get_queued_msg_length(s->ws)>MAX_QUEUE){
            printf("QUEUE %d\n",s->id);s->dead=true;
        }
    }
    if(s->dead)return;
    if(s->state==STREAM)schedule_frame(s,now);
    if(s->dead)return;
    if(s->state==DRAIN&&!wslay_event_want_write(s->ws))close_ws(s,1000);
    if(wslay_event_want_write(s->ws)){
        if(!s->stall)s->stall=now;
        if(now-s->stall>=STALL_MS){printf("STALL %d\n",s->id);s->dead=true;return;}
        if(events&POLLOUT){s->io_budget=TX_BUDGET;if(wslay_event_send(s->ws)!=0)s->dead=true;}
    }
    if(!wslay_event_want_write(s->ws)){
        s->stall=0;
        if(s->state==DRAIN)close_ws(s,1000);
    }
    if(!wslay_event_want_read(s->ws)&&!wslay_event_want_write(s->ws))s->dead=true;
}
static bool read_fixture(const char *path) {
    int fd=open(path,O_RDONLY|O_NONBLOCK);if(fd<0)return false;
    struct stat st;
    if(fstat(fd,&st)||!S_ISREG(st.st_mode)||st.st_size<5||st.st_size>MAX_FIXTURE){close(fd);return false;}
    FILE *f=fdopen(fd,"rb");if(!f){close(fd);return false;}
    size_t n=(size_t)st.st_size;fixture=malloc(n);
    if(!fixture||fread(fixture,1,n,f)!=n){fclose(f);return false;}fclose(f);
    size_t off=0;
    while(off<n){
        if(n-off<4||unit_count==MAX_UNITS)return false;
        uint32_t len=get32(fixture+off);off+=4;
        if(!len||len>MAX_AU||len>n-off)return false;
        units[unit_count++]=(struct unit){fixture+off,len};off+=len;
    }
    return unit_count>0;
}
static bool parse_ms(const char *v,uint64_t *out) {
    char *end=NULL;
    unsigned long n=strtoul(v,&end,10);
    if(!*v||*end||n<100||n>15000)return false;
    *out=n;return true;
}
static bool origin_ok(const char *v) {
    if(!strcmp(v,"https://viewer.example"))return true;
    if(strncmp(v,"http://127.0.0.1:",17))return false;
    const char *port=v+17;
    if(!*port||strspn(port,"0123456789")!=strlen(port)||strlen(port)>5)return false;
    unsigned long n=strtoul(port,NULL,10);return n>0&&n<=65535;
}
int main(int argc,char **argv) {
    uint64_t pair_ms=10000;
    bool raw_busy=false;
    if(argc<5||strcmp(argv[1],"--loopback-experiment")||strcmp(argv[3],"--origin")||!origin_ok(argv[4])){
        fprintf(stderr,"Host only: native_ws --loopback-experiment <synthetic fixture> --origin <permitted test origin>\n");return 2;
    }
    allowed_origin=argv[4];
    for(int i=5;i<argc;i++){
        if(!strcmp(argv[i],"--fake-tcp-busy"))raw_busy=true;
        else if(!strcmp(argv[i],"--stall-after-info"))fault_stall=true;
        else if(!strcmp(argv[i],"--pair-ms")&&i+1<argc){if(!parse_ms(argv[++i],&pair_ms))return 2;}
        else if(!strcmp(argv[i],"--session-ms")&&i+1<argc){if(!parse_ms(argv[++i],&session_ms))return 2;}
        else return 2;
    }
    if(!read_fixture(argv[2])){free(fixture);fprintf(stderr,"Invalid bounded fixture.\n");return 2;}
    setvbuf(stdout,NULL,_IONBF,0);signal(SIGPIPE,SIG_IGN);signal(SIGTERM,on_signal);signal(SIGINT,on_signal);
    atomic_init(&owner,raw_busy?1:0);
    int ls=socket(AF_INET,SOCK_STREAM,0);
    struct sockaddr_in local={.sin_family=AF_INET,.sin_addr={.s_addr=htonl(UINT32_C(0x7f000001))},.sin_port=0};
    if(ls<0||!nonblock(ls)||bind(ls,(struct sockaddr*)&local,sizeof local)||listen(ls,SLOTS)){
        if(ls>=0)close(ls);
        free(fixture);return 1;
    }
    socklen_t sl=sizeof local;
    if(getsockname(ls,(struct sockaddr*)&local,&sl)||!tg_ws_random_token(pair_secret)){close(ls);free(fixture);return 1;}
    snprintf(authority,sizeof authority,"127.0.0.1:%u",ntohs(local.sin_port));
    pair_until=now_ms()+pair_ms;
    printf("READY %u ",ntohs(local.sin_port));for(size_t i=0;i<sizeof pair_secret;i++)printf("%02x",pair_secret[i]);printf("\n");
    struct slot slots[SLOTS]={0};for(int i=0;i<SLOTS;i++){slots[i].fd=-1;slots[i].id=i+2;}
    uint64_t hard_deadline=now_ms()+25000;
    while(!stopping&&now_ms()<hard_deadline){
        struct pollfd pf[SLOTS+1]={{.fd=ls,.events=POLLIN}};
        for(int i=0;i<SLOTS;i++){
            struct slot *s=&slots[i];short events=0;
            if(s->fd>=0){
                if(s->ws){if(wslay_event_want_read(s->ws))events|=POLLIN;if(wslay_event_want_write(s->ws))events|=POLLOUT;}
                else events=s->state==HTTP_IN?POLLIN:POLLOUT;
            }
            pf[i+1]=(struct pollfd){.fd=s->fd,.events=events};
        }
        int r=poll(pf,SLOTS+1,10);
        if(r<0&&errno!=EINTR)break;
        uint64_t now=now_ms();
        if(!pair_used&&now>=pair_until){pair_used=true;tg_ws_clear(pair_secret,sizeof pair_secret);}
        if(pf[0].revents&POLLIN){
            struct sockaddr_in peer;socklen_t plen=sizeof peer;
            int fd=accept(ls,(struct sockaddr*)&peer,&plen);
            if(fd>=0){
                struct slot *s=NULL;
                for(int i=0;i<SLOTS&&!s;i++)if(slots[i].fd<0)s=&slots[i];
                if(!s||peer.sin_addr.s_addr!=htonl(UINT32_C(0x7f000001))||!nonblock(fd))close(fd);
                else {int snd=32768;setsockopt(fd,SOL_SOCKET,SO_SNDBUF,&snd,sizeof snd);s->fd=fd;s->state=HTTP_IN;s->deadline=now+HANDSHAKE_MS;}
            }
        }
        for(int i=0;i<SLOTS;i++){
            struct slot *s=&slots[i];if(s->fd<0)continue;
            if(pf[i+1].revents&(POLLERR|POLLHUP|POLLNVAL)){disconnect(s);continue;}
            if(now>=s->deadline){
                if(s->state==STREAM)finish(s,"time limit");
                else if(s->ws&&s->state!=DRAIN&&s->state!=CLOSING)close_ws(s,1008);
                else s->dead=true;
            }
            if(!s->dead){if(s->ws)service_ws(s,pf[i+1].revents,now);else service_http(s,pf[i+1].revents);}
            if(s->dead)disconnect(s);
        }
    }
    for(int i=0;i<SLOTS;i++)disconnect(&slots[i]);
    close(ls);tg_ws_clear(pair_secret,sizeof pair_secret);free(fixture);
    printf("STOP owner=%d\n",atomic_load(&owner));return atomic_load(&owner)==(raw_busy?1:0)?0:1;
}
