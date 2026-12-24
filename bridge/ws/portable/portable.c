// SPDX-License-Identifier: AGPL-3.0-or-later
// SHA-1 here is solely the public RFC6455 handshake transform, not authentication.
#define _DEFAULT_SOURCE
#include "portable.h"
#include <errno.h>
#include <stdlib.h>
#include <string.h>
#include <tinycrypt/sha256.h>
#include <tinycrypt/constants.h>
#if defined(__ANDROID__) || defined(__linux__)
#include <sys/random.h>
#endif
unsigned char *lws_SHA1(const unsigned char *d,size_t n,unsigned char *md);
int lws_b64_encode_string(const char *in,int in_len,char *out,int out_size);
int lws_timingsafe_bcmp(const void *a,const void *b,uint32_t len);
bool tg_ws_accept_key(const char *key,size_t size,char out[32]) {
    if(size!=24||key[22]!='='||key[23]!='=')return false;
    // A canonical 16-byte Base64 key has 22 alphabet characters plus padding;
    // the final alphabet character must encode the remaining two data bits.
    const char *alphabet="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    for(size_t i=0;i<22;i++)if(!key[i]||!strchr(alphabet,key[i]))return false;
    if(!strchr("AQgw",key[21]))return false;
    uint8_t seed[60],hash[20];
    memcpy(seed,key,24);memcpy(seed+24,"258EAFA5-E914-47DA-95CA-C5AB0DC85B11",36);
    return lws_SHA1(seed,sizeof seed,hash)==hash &&
           lws_b64_encode_string((const char*)hash,20,out,32)==28;
}
bool tg_ws_random_token(uint8_t token[32]) {
#if defined(__ANDROID__) || defined(__linux__)
    // Public Android API28 getrandom; fail closed if entropy is not ready.
    size_t off=0;
    for(unsigned tries=0;tries<8&&off<32;tries++){
        ssize_t n=getrandom(token+off,32-off,GRND_NONBLOCK);
        if(n<0&&errno==EINTR)continue;
        if(n<=0)break;
        off+=(size_t)n;
    }
    if(off==32)return true;
    tg_ws_clear(token,32);return false;
#elif defined(__APPLE__)
    arc4random_buf(token,32);return true;
#else
    tg_ws_clear(token,32);return false;
#endif
}
bool tg_ws_token_digest(const uint8_t token[32],uint8_t digest[32]){
    struct tc_sha256_state_struct state;
    bool ok=tc_sha256_init(&state)==TC_CRYPTO_SUCCESS &&
            tc_sha256_update(&state,token,32)==TC_CRYPTO_SUCCESS &&
            tc_sha256_final(digest,&state)==TC_CRYPTO_SUCCESS;
    tg_ws_clear(&state,sizeof state);
    if(!ok)tg_ws_clear(digest,32);
    return ok;
}
// SDK Launch.args accepts 63 bytes + NUL. Encode all 256 digest bits as
// canonical unpadded RFC4648 base64url (43 ASCII bytes); never the raw token.
bool tg_ws_base64url_digest(const char *text,uint8_t digest[32]){
    const char *alphabet="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    if(strlen(text)!=43)goto invalid;
    uint32_t acc=0;
    unsigned bits=0;
    size_t off=0;
    for(size_t i=0;i<43;i++){
        const char *ch=strchr(alphabet,text[i]);
        if(!ch)goto invalid;
        acc=(acc<<6)|(uint32_t)(ch-alphabet);
        bits+=6;
        if(bits>=8){
            bits-=8;
            digest[off++]=(uint8_t)(acc>>bits);
        }
    }
    // Thirty-two bytes leave two padding bits; noncanonical encodings fail.
    if(off==32&&bits==2&&(acc&3u)==0)return true;
invalid:
    tg_ws_clear(digest,32);
    return false;
}
bool tg_ws_token_equal(const uint8_t a[32],const uint8_t b[32]){
    return lws_timingsafe_bcmp(a,b,32)==0;
}
void tg_ws_clear(void *p,size_t n){
    volatile uint8_t *q=p;while(n--)*q++=0;
}
