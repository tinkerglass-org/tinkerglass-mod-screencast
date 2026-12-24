// SPDX-License-Identifier: AGPL-3.0-or-later
#ifndef TG_WS_PORTABLE_H
#define TG_WS_PORTABLE_H
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
bool tg_ws_accept_key(const char *key,size_t size,char out[32]);
bool tg_ws_random_token(uint8_t token[32]);
bool tg_ws_token_digest(const uint8_t token[32],uint8_t digest[32]);
bool tg_ws_base64url_digest(const char *text,uint8_t digest[32]);
bool tg_ws_token_equal(const uint8_t a[32],const uint8_t b[32]);
void tg_ws_clear(void *p,size_t size);
#endif
