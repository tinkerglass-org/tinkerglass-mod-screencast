// SPDX-License-Identifier: AGPL-3.0-or-later
#include "http_upgrade.h"
#include "portable/portable.h"
#include "picohttpparser.h"
#include <stdlib.h>
#include <string.h>
#include <strings.h>

static bool eq(const char *v,size_t n,const char *expected) {
    return expected&&n==strlen(expected)&&memcmp(v,expected,n)==0;
}
static bool eq_ci(const char *v,size_t n,const char *expected) {
    return n==strlen(expected)&&strncasecmp(v,expected,n)==0;
}
static bool label(const char *v,size_t n){
    if(n<1||n>63||v[0]=='-'||v[n-1]=='-')return false;
    for(size_t i=0;i<n;i++)if(!(v[i]>='a'&&v[i]<='z')&&!(v[i]>='0'&&v[i]<='9')&&v[i]!='-')return false;
    return true;
}
bool tg_ws_alias_valid(const char *name){
    size_t n=strlen(name);
    return n>6&&n<=63&&!strcmp(name+n-6,".local")&&label(name,n-6);
}
static bool valid_port(const char *str){
    if(!*str||strspn(str,"0123456789")!=strlen(str)||strlen(str)>5)return false;
    unsigned long p=strtoul(str,NULL,10);return p>0&&p<=65535;
}
bool tg_ws_origin_valid(const char *origin,bool allow_loopback_http){
    if(strlen(origin)>63)return false;
    if(allow_loopback_http&&!strncmp(origin,"http://127.0.0.1:",17))
        return valid_port(origin+17);
    if(strncmp(origin,"https://",8))return false;
    const char *host=origin+8,*port=strchr(host,':');
    const char *end=port?port:host+strlen(host);
    if(port&&!valid_port(port+1))return false;
    while(host<end){
        const char *dot=memchr(host,'.',(size_t)(end-host));
        const char *part=dot?dot:end;
        if(!label(host,(size_t)(part-host)))return false;
        if(!dot)return true;
        host=dot+1;
    }
    return false;
}
static bool connection_upgrade(const char *v,size_t n){
    size_t start=0;
    while(start<n){
        size_t end=start;while(end<n&&v[end]!=',')++end;
        while(start<end&&(v[start]==' '||v[start]=='\t'))++start;
        size_t trimmed=end;while(trimmed>start&&(v[trimmed-1]==' '||v[trimmed-1]=='\t'))--trimmed;
        if(eq_ci(v+start,trimmed-start,"upgrade"))return true;
        start=end+1;
    }
    return false;
}
enum hdr { H_HOST,H_ORIGIN,H_CONNECTION,H_UPGRADE,H_KEY,H_VERSION,H_PROTOCOL,H_EXT,H_CONTENT,H_TRANSFER,H_AUTH,H_COUNT };
static const char *const names[H_COUNT]={"host","origin","connection","upgrade","sec-websocket-key","sec-websocket-version","sec-websocket-protocol","sec-websocket-extensions","content-length","transfer-encoding","authorization"};
int tg_ws_http_upgrade(const char *buf,size_t len,const char *authority,const char *alias_authority,
                       const char *origin,char accept[32]){
    if(len>TG_WS_HTTP_CAP)return -1;
    const char *method,*path;size_t mn,pn,nh=32;int minor;
    struct phr_header headers[32];
    int r=phr_parse_request(buf,len,&method,&mn,&path,&pn,&minor,headers,&nh,0);
    if(r==-2&&len<TG_WS_HTTP_CAP)return 0;
    if(r<0||(size_t)r!=len||minor!=1||!eq(method,mn,"GET")||!eq(path,pn,TG_WS_PATH))return -1;
    const struct phr_header *found[H_COUNT]={0};
    for(size_t i=0;i<nh;i++){
        if(!headers[i].name)return -1;
        for(size_t h=0;h<H_COUNT;h++){
            if(!eq_ci(headers[i].name,headers[i].name_len,names[h]))continue;
            if(found[h])return -1;
            found[h]=&headers[i];
        }
    }
    for(int h=H_HOST;h<=H_PROTOCOL;h++)if(!found[h])return -1;
    #define V(h) found[h]->value,found[h]->value_len
    if(found[H_CONTENT]||found[H_TRANSFER]||found[H_AUTH]||
       (!eq(V(H_HOST),authority)&&!eq(V(H_HOST),alias_authority))||
       !eq(V(H_ORIGIN),origin)||!connection_upgrade(V(H_CONNECTION))||
       !eq_ci(V(H_UPGRADE),"websocket")||!eq(V(H_VERSION),"13")||
       !eq(V(H_PROTOCOL),TG_WS_PROTOCOL)||!tg_ws_accept_key(V(H_KEY),accept))return -1;
    #undef V
    return 1;
}
