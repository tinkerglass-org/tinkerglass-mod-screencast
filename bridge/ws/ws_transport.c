// SPDX-License-Identifier: AGPL-3.0-or-later
#define _POSIX_C_SOURCE 200809L
#include "ws_transport.h"
#include "http_upgrade.h"
#include "record_pump.h"
#include "portable/portable.h"
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>
#include <wslay/wslay.h>

enum { HELLO_MS=4500, HEADER_MS=2000, STALL_MS=500, RECORD_MS=3000,
       SESSION_MS=30*60*1000, RX_BUDGET=512, TX_BUDGET=8192, COMMAND_MAX=28, HTTP_OUT_CAP=256,
       MAX_FRAGMENTS=16, RX_FRAMES_PER_S=64 };
enum ws_phase { PAIR, HELO, RAW, FINISH };
struct tg_ws_transport {
    int net,raw;
    pthread_t thread;
    char authority[32],alias_authority[80],origin[65];
    struct tg_ws_pair_grant *grant;
    struct tg_ws_record_pump pump;
    wslay_event_context_ptr ws;
    enum ws_phase phase;
    bool failed,quitting,raw_eof;
    uint64_t deadline,network_progress,raw_command_since,rx_window;
    unsigned io_budget,rx_frames,fragments;
    uint8_t cmd[COMMAND_MAX];
    size_t cmd_len,cmd_at;
};
static uint64_t ws_now(void){
    struct timespec t;
    if(clock_gettime(CLOCK_MONOTONIC,&t)!=0)return 0;
    return (uint64_t)t.tv_sec*1000u+(uint64_t)t.tv_nsec/1000000u;
}
static bool nonblock(int fd){
    int flags=fcntl(fd,F_GETFL,0);
    return flags>=0&&fcntl(fd,F_SETFL,flags|O_NONBLOCK)==0;
}
static bool fd_close_on_exec(int fd){
    int flags=fcntl(fd,F_GETFD,0);
    return flags>=0&&fcntl(fd,F_SETFD,flags|FD_CLOEXEC)==0;
}
static uint32_t be32(const uint8_t *p){return ((uint32_t)p[0]<<24)|((uint32_t)p[1]<<16)|((uint32_t)p[2]<<8)|p[3];}
static bool wait_io(int fd,short events,uint64_t by){
    for(;;){
        uint64_t now=ws_now();
        if(!now||now>=by)return false;
        struct pollfd p={fd,events,0};
        int r=poll(&p,1,(int)(by-now));
        if(r>0)return (p.revents&events)&&!(p.revents&(POLLERR|POLLNVAL));
        if(r==0||errno!=EINTR)return false;
    }
    return false;
}
static bool send_http(int fd,const char *p,size_t n,uint64_t deadline){
    while(n&&ws_now()<deadline){
        ssize_t r=send(fd,p,n,0);
        if(r>0){p+=r;n-=(size_t)r;continue;}
        if(r<0&&(errno==EAGAIN||errno==EWOULDBLOCK||errno==EINTR)&&wait_io(fd,POLLOUT,deadline))continue;
        return false;
    }
    return n==0;
}
static bool handshake(struct tg_ws_transport *t,uint64_t absolute){
    char request[TG_WS_HTTP_CAP],accept[32],answer[HTTP_OUT_CAP];
    size_t len=0;uint64_t end=ws_now()+HEADER_MS;if(end>absolute)end=absolute;
    char *alias=t->alias_authority[0]?t->alias_authority:NULL;
    int decision=0;
    while(ws_now()<end&&len<sizeof request){
        ssize_t r=recv(t->net,request+len,sizeof request-len,0);
        if(r>0){
            len+=(size_t)r;
            decision=tg_ws_http_upgrade(request,len,t->authority,alias,t->origin,accept);
            if(decision)break;
        }else if(r<0&&(errno==EAGAIN||errno==EWOULDBLOCK||errno==EINTR)){
            if(!wait_io(t->net,POLLIN,end))break;
        }else break;
    }
    int n=decision==1?snprintf(answer,sizeof answer,
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\nSec-WebSocket-Protocol: " TG_WS_PROTOCOL "\r\n\r\n",accept)
       :snprintf(answer,sizeof answer,"HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    if(n<=0||(size_t)n>=sizeof answer)return false;
    return send_http(t->net,answer,(size_t)n,ws_now()+STALL_MS)&&decision==1;
}
static ssize_t recv_cb(wslay_event_context_ptr ws,uint8_t *buf,size_t len,int flags,void *user){
    struct tg_ws_transport *t=user;(void)flags;
    if(!t->io_budget){wslay_event_set_error(ws,WSLAY_ERR_WOULDBLOCK);return -1;}
    if(len>t->io_budget)len=t->io_budget;
    ssize_t n=recv(t->net,buf,len,0);
    if(n>0){t->io_budget-=(unsigned)n;return n;}
    wslay_event_set_error(ws,n<0&&(errno==EAGAIN||errno==EWOULDBLOCK||errno==EINTR)?WSLAY_ERR_WOULDBLOCK:WSLAY_ERR_CALLBACK_FAILURE);return -1;
}
static ssize_t send_cb(wslay_event_context_ptr ws,const uint8_t *buf,size_t len,int flags,void *user){
    struct tg_ws_transport *t=user;(void)flags;
    if(!t->io_budget){wslay_event_set_error(ws,WSLAY_ERR_WOULDBLOCK);return -1;}
    if(len>t->io_budget)len=t->io_budget;
    ssize_t n=send(t->net,buf,len,0);
    if(n>0){t->io_budget-=(unsigned)n;t->network_progress=ws_now();return n;}
    wslay_event_set_error(ws,n<0&&(errno==EAGAIN||errno==EWOULDBLOCK||errno==EINTR)?WSLAY_ERR_WOULDBLOCK:WSLAY_ERR_CALLBACK_FAILURE);return -1;
}
static void finish_ws(struct tg_ws_transport *t,uint16_t code,bool abrupt_raw){
    if(t->phase==FINISH)return;
    if(abrupt_raw)shutdown(t->raw,SHUT_RDWR);
    else shutdown(t->raw,SHUT_WR);
    if(wslay_event_queue_close(t->ws,code,NULL,0)!=0){t->failed=true;return;}
    t->phase=FINISH;t->deadline=ws_now()+STALL_MS;
}
static void frame_start(wslay_event_context_ptr ws,const struct wslay_event_on_frame_recv_start_arg *a,void *user){
    struct tg_ws_transport *t=user;(void)ws;
    uint64_t now=ws_now();
    if(now-t->rx_window>=1000){t->rx_window=now;t->rx_frames=0;}
    /* A 125-byte message limit alone does not bound zero-length continuations.
     * Normal browser commands are 8–40 bytes, so fail closed on excessive
     * fragmentation or control-frame floods, including zero-length frames. */
    if(++t->rx_frames>RX_FRAMES_PER_S||(a->opcode<8&&++t->fragments>MAX_FRAGMENTS))t->failed=true;
}
static void received(wslay_event_context_ptr ws,const struct wslay_event_on_msg_recv_arg *a,void *user){
    struct tg_ws_transport *t=user;
    if(a->opcode>=8||t->phase==FINISH||t->failed)return;
    t->fragments=0;
    const uint8_t *p=a->msg;size_t n=a->msg_length;
    if(a->opcode!=WSLAY_BINARY_FRAME){finish_ws(t,1003,true);return;}
    if(t->phase==PAIR){
        if(n!=40||be32(p)!=36||memcmp(p+4,"PAIR",4)||!tg_ws_grant_consume(t->grant,p+8,ws_now())){
            finish_ws(t,1008,true);return;
        }
        const uint8_t ack[]={0,0,0,4,'P','A','O','K'};
        struct wslay_event_msg msg={.opcode=WSLAY_BINARY_FRAME,.msg=ack,.msg_length=sizeof ack};
        if(wslay_event_queue_msg(ws,&msg)!=0){t->failed=true;return;}
        t->phase=HELO;return;
    }
    if(t->quitting||t->cmd_len||!tg_ws_client_record_valid(p,n,t->phase==HELO)){
        finish_ws(t,1008,true);return;
    }
    memcpy(t->cmd,p,n);t->cmd_len=n;t->cmd_at=0;t->raw_command_since=ws_now();
    if(t->phase==HELO){t->phase=RAW;t->deadline=ws_now()+SESSION_MS;}
    else if(!memcmp(p+4,"QUIT",4))t->quitting=true;
}
static const struct wslay_event_callbacks callbacks={
    .recv_callback=recv_cb,.send_callback=send_cb,.on_msg_recv_callback=received,.on_frame_recv_start_callback=frame_start
};
static void forward_command(struct tg_ws_transport *t){
    if(!t->cmd_len)return;
    ssize_t n=send(t->raw,t->cmd+t->cmd_at,t->cmd_len-t->cmd_at,0);
    if(n>0){
        t->cmd_at+=(size_t)n;
        if(t->cmd_at==t->cmd_len){t->cmd_len=t->cmd_at=0;t->raw_command_since=0;}
    }else if(n==0||!(errno==EAGAIN||errno==EWOULDBLOCK||errno==EINTR))t->failed=true;
}
static void *worker(void *opaque){
    struct tg_ws_transport *t=opaque;
    t->deadline=ws_now()+HELLO_MS;t->phase=PAIR;
    wslay_event_context_ptr ws=NULL;
    if(!handshake(t,t->deadline)||wslay_event_context_server_init(&ws,&callbacks,t)!=0)goto done;
    t->ws=ws;
    wslay_event_config_set_max_recv_msg_length(t->ws,125);
    tg_ws_record_pump_init(&t->pump,t->raw);
    while(!t->failed){
        uint64_t now=ws_now();
        if(!now||now>=t->deadline){if(t->phase==FINISH)break;finish_ws(t,1008,true);continue;}
        if(t->cmd_len&&now-t->raw_command_since>=STALL_MS)break;
        if(tg_ws_record_pump_expired(&t->pump,now,RECORD_MS))break;
        if(t->pump.failed)break;
        short nevents=0,revents=0;
        if(wslay_event_want_read(t->ws))nevents|=POLLIN;
        if(wslay_event_want_write(t->ws)&&(!t->pump.waiting_source||t->phase==FINISH))nevents|=POLLOUT;
        if(t->phase==RAW){
            if(t->cmd_len)revents|=POLLOUT;
            if(!t->raw_eof&&(!t->pump.active||t->pump.waiting_source||t->pump.generated))revents|=POLLIN;
        }
        struct pollfd pf[2]={{t->net,nevents,0},{t->phase==FINISH?-1:t->raw,revents,0}};
        int n=poll(pf,2,20);
        if(n<0){if(errno==EINTR)continue;break;}
        if(pf[0].revents&(POLLERR|POLLHUP|POLLNVAL))break;
        if(pf[1].revents&(POLLERR|POLLNVAL))break;
        if((t->phase==PAIR||t->phase==HELO)&&(pf[1].revents&POLLHUP))break;
        bool received_network=false;
        if((pf[0].revents&POLLIN)&&wslay_event_want_read(t->ws)){
            received_network=true;t->io_budget=RX_BUDGET;
            if(wslay_event_recv(t->ws)!=0){
                shutdown(t->raw,SHUT_RDWR);
                if(wslay_event_want_write(t->ws)){t->phase=FINISH;t->deadline=now+STALL_MS;}
                else break;
            }
            if(wslay_event_get_queued_msg_count(t->ws)>8)break;
            if(!wslay_event_want_read(t->ws)&&t->phase!=FINISH){
                shutdown(t->raw,SHUT_RDWR);t->phase=FINISH;t->deadline=ws_now()+STALL_MS;
            }
        }
        if(t->failed)break;
        if(t->phase==RAW){
            if((pf[1].revents&POLLOUT)&&t->cmd_len)forward_command(t);
            if(t->failed)break;
            if(!t->cmd_len&&!t->raw_eof){
                int r=tg_ws_record_pump_prepare(&t->pump,t->ws,now);
                if(r<0)break;
                if(r==2)t->raw_eof=true;
            }
            if(t->raw_eof&&!wslay_event_want_write(t->ws))finish_ws(t,1000,false);
        }
        if(wslay_event_want_write(t->ws)){
            if(!t->network_progress)t->network_progress=now;
            if(!t->pump.waiting_source&&now>=t->network_progress&&now-t->network_progress>=STALL_MS)break;
            if((pf[0].revents&POLLOUT)||(pf[1].revents&(POLLIN|POLLHUP))||received_network){
                t->io_budget=TX_BUDGET;
                if(wslay_event_send(t->ws)!=0)break;
            }
            if(t->pump.waiting_source)t->network_progress=0;
        }else t->network_progress=0;
        if(!wslay_event_want_read(t->ws)&&!wslay_event_want_write(t->ws))break;
    }
done:
    if(t->ws)wslay_event_context_free(t->ws);
    shutdown(t->raw,SHUT_RDWR);close(t->raw);
    shutdown(t->net,SHUT_RDWR);close(t->net);
    return NULL;
}
int tg_ws_transport_start(int network_fd,const char *ip,int port,const char *alias,
                          const char *origin,struct tg_ws_pair_grant *grant,struct tg_ws_transport **out){
    *out=NULL;
    struct in_addr address;
    if(inet_pton(AF_INET,ip,&address)!=1||port<=0||port>65535||
       !tg_ws_origin_valid(origin,true)||(alias&&*alias&&!tg_ws_alias_valid(alias))||
       !nonblock(network_fd)||!fd_close_on_exec(network_fd)||!grant){close(network_fd);return -1;}
    int f[2];
    if(socketpair(AF_UNIX,SOCK_STREAM,0,f)!=0){close(network_fd);return -1;}
    int snd=65536;
    (void)setsockopt(f[0],SOL_SOCKET,SO_SNDBUF,&snd,sizeof snd);
    (void)setsockopt(f[1],SOL_SOCKET,SO_SNDBUF,&snd,sizeof snd);
    if(!nonblock(f[1])||!fd_close_on_exec(f[0])||!fd_close_on_exec(f[1])){
        close(f[0]);close(f[1]);close(network_fd);return -1;
    }
    struct tg_ws_transport *t=calloc(1,sizeof *t);
    if(!t){close(f[0]);close(f[1]);close(network_fd);return -1;}
    t->net=network_fd;t->raw=f[1];t->grant=grant;
    snprintf(t->authority,sizeof t->authority,"%s:%d",ip,port);
    if(alias&&*alias)snprintf(t->alias_authority,sizeof t->alias_authority,"%s:%d",alias,port);
    snprintf(t->origin,sizeof t->origin,"%s",origin);
    pthread_attr_t attr;
    if(pthread_attr_init(&attr)!=0)goto fail;
#if defined(__ANDROID__)
    if(pthread_attr_setstacksize(&attr,256*1024)!=0){pthread_attr_destroy(&attr);goto fail;}
#endif
    // Keep supervisor TERM/INT on the existing session thread, not the IO worker.
    sigset_t set,old;sigemptyset(&set);sigaddset(&set,SIGTERM);sigaddset(&set,SIGINT);
    if(pthread_sigmask(SIG_BLOCK,&set,&old)!=0){pthread_attr_destroy(&attr);goto fail;}
    int err=pthread_create(&t->thread,&attr,worker,t);
    pthread_sigmask(SIG_SETMASK,&old,NULL);
    pthread_attr_destroy(&attr);
    if(err!=0)goto fail;
    *out=t;return f[0];
fail:
    close(f[0]);close(f[1]);close(network_fd);free(t);return -1;
}
void tg_ws_transport_join(struct tg_ws_transport *transport){
    if(transport){pthread_join(transport->thread,NULL);free(transport);}
}
