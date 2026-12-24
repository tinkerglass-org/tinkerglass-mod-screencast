// SPDX-License-Identifier: AGPL-3.0-or-later
#include "portable/portable.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>
int main(void){
    char accept[32];
    assert(tg_ws_accept_key("dGhlIHNhbXBsZSBub25jZQ==",24,accept));
    assert(!strcmp(accept,"s3pPLMBiTxaQ9kYGzzhZRbK+xOo="));
    assert(!tg_ws_accept_key("dGhlIHNhbXBsZSBub25jZR==",24,accept));
    assert(!tg_ws_accept_key("dGhlIHNhbXBsZSBub25jZQ=",23,accept));
    assert(!tg_ws_accept_key("dGhlIHNhbXBs_SBiY25jZQ==",24,accept));
    uint8_t digest[32],expected[32],zero[32]={0};
    assert(tg_ws_token_digest(zero,digest));
    assert(tg_ws_base64url_digest("Zmh6rfhivXdsj8GLjp-OIAiXFIVu4jOzkCpZHQ1fKSU",expected));
    assert(tg_ws_token_equal(digest,expected));
    assert(tg_ws_base64url_digest("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8",expected));
    for(size_t i=0;i<32;i++)assert(expected[i]==i);
    assert(tg_ws_base64url_digest("__________________________________________8",expected));
    for(size_t i=0;i<32;i++)assert(expected[i]==255);
    assert(!tg_ws_base64url_digest("Zmh6rfhivXdsj8GLjp-OIAiXFIVu4jOzkCpZHQ1fKSV",expected)); /* nonzero padding bits */
    assert(!tg_ws_base64url_digest("Zmh6rfhivXdsj8GLjp+OIAiXFIVu4jOzkCpZHQ1fKSU",expected)); /* wrong alphabet */
    assert(!tg_ws_base64url_digest("Zmh6rfhivXdsj8GLjp-OIAiXFIVu4jOzkCpZHQ1fKSU=",expected));
    assert(!tg_ws_base64url_digest("Zmh6rfhivXdsj8GLjp-OIAiXFIVu4jOzkCpZHQ1fKS",expected));
    assert(!tg_ws_base64url_digest("66687aadf862bd776c8fc18b8e9f8e20089714856ee233b3902a591d0d5f2925",expected));
    uint8_t a[32],b[32];
    assert(tg_ws_random_token(a));assert(tg_ws_random_token(b));
    assert(!tg_ws_token_equal(a,b));memcpy(b,a,32);assert(tg_ws_token_equal(a,b));
    b[31]^=1;assert(!tg_ws_token_equal(a,b));
    tg_ws_clear(a,32);for(size_t i=0;i<32;i++)assert(a[i]==0);
    puts("portable RFC6455 key and token checks ok");
}
