// SPDX-License-Identifier: AGPL-3.0-or-later
#include "record_pump.h"
#include <errno.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

static uint32_t be32(const uint8_t *p){
    return ((uint32_t)p[0]<<24)|((uint32_t)p[1]<<16)|((uint32_t)p[2]<<8)|p[3];
}
static bool tag(const uint8_t *p,const char *t){return memcmp(p+4,t,4)==0;}
static bool valid_header(const uint8_t *h){
    const uint32_t n=be32(h);
    if(n<4)return false;
    if(tag(h,"INFO"))return n==28;
    if(tag(h,"FRAM"))return n>16&&n<=16+TG_WS_MAX_AU;
    if(tag(h,"STAT"))return n==56;
    if(tag(h,"PONG"))return n==20;
    return tag(h,"DONE")&&n<=1028;
}
void tg_ws_record_pump_init(struct tg_ws_record_pump *p,int raw_fd){
    memset(p,0,sizeof *p);p->raw_fd=raw_fd;
}
static ssize_t generate(wslay_event_context_ptr ctx,uint8_t *out,size_t cap,
                       const union wslay_event_msg_source *source,int *eof,void *user){
    struct tg_ws_record_pump *p=source->data;(void)user;
    size_t at=0;p->waiting_source=false;
    if(p->offset<8){
        size_t n=8-p->offset;if(n>cap)n=cap;
        memcpy(out,p->header+p->offset,n);p->offset+=n;at=n;
    }
    if(at<cap&&p->remaining){
        size_t want=cap-at;if(want>p->remaining)want=p->remaining;
        ssize_t got=recv(p->raw_fd,out+at,want,0);
        if(got>0){at+=(size_t)got;p->remaining-=(size_t)got;}
        else if(got<0&&(errno==EAGAIN||errno==EWOULDBLOCK||errno==EINTR))p->waiting_source=true;
        else {
            // partial raw record cannot produce a complete WebSocket message; caller must close
            // the entire WS session, never append DONE or another message.
            p->failed=true;wslay_event_set_error(ctx,WSLAY_ERR_CALLBACK_FAILURE);return -1;
        }
    }
    if(p->offset==8&&!p->remaining){*eof=1;p->generated=true;}
    return (ssize_t)at;
}
int tg_ws_record_pump_prepare(struct tg_ws_record_pump *p,wslay_event_context_ptr ws,uint64_t now_ms){
    if(p->failed)return -1;
    if(p->active){
        if(!p->generated||wslay_event_want_write(ws))return 0;
        int fd=p->raw_fd;tg_ws_record_pump_init(p,fd);
    }
    if(wslay_event_want_write(ws))return 0; // queue only one application record at a time
    ssize_t got=recv(p->raw_fd,p->header+p->have,8-p->have,0);
    if(got==0){
        if(!p->have)return 2;
        p->failed=true;return -1;
    }
    if(got<0){
        if(errno==EAGAIN||errno==EWOULDBLOCK||errno==EINTR)return 0;
        p->failed=true;return -1;
    }
    if(!p->have)p->started_ms=now_ms;
    p->have+=(size_t)got;
    if(p->have<8)return 0;
    if(!valid_header(p->header)){p->failed=true;return -1;}
    p->remaining=be32(p->header)-4;
    struct wslay_event_fragmented_msg msg={.opcode=WSLAY_BINARY_FRAME,.source={.data=p},.read_callback=generate};
    if(wslay_event_queue_fragmented_msg(ws,&msg)!=0){p->failed=true;return -1;}
    p->active=true;p->waiting_source=false;return 1;
}
bool tg_ws_record_pump_expired(const struct tg_ws_record_pump *p,uint64_t now_ms,uint64_t max_ms){
    return p->have&&now_ms>=p->started_ms&&now_ms-p->started_ms>=max_ms;
}
bool tg_ws_client_record_valid(const uint8_t *bytes,size_t n,bool waiting_helo){
    if(n<8||n>28||be32(bytes)!=n-4)return false;
    if(waiting_helo)return n==28&&tag(bytes,"HELO")&&be32(bytes+8)==5&&
        (be32(bytes+16)==0||be32(bytes+16)==1)&&be32(bytes+20)==0&&be32(bytes+24)==0;
    return (n==16&&tag(bytes,"PING"))||(n==8&&tag(bytes,"QUIT"));
}
