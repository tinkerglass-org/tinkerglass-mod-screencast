// SPDX-License-Identifier: AGPL-3.0-or-later
#ifndef TG_WS_HTTP_UPGRADE_H
#define TG_WS_HTTP_UPGRADE_H
#include <stdbool.h>
#include <stddef.h>
#define TG_WS_HTTP_CAP 4096u
#define TG_WS_PROTOCOL "tg-screencast.v5"
#define TG_WS_PATH "/v1/cast"
bool tg_ws_origin_valid(const char *origin,bool allow_loopback_http);
bool tg_ws_alias_valid(const char *name);
// Parse one exact HTTP/1.1 upgrade, with no request body or pipelined bytes.
// 0 incomplete, -1 rejected, 1 valid. Accept output is standard RFC6455 transform.
int tg_ws_http_upgrade(const char *buf,size_t len,const char *authority,const char *alias_authority,
                       const char *origin,char accept[32]);
#endif
