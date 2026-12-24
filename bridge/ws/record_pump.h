// SPDX-License-Identifier: AGPL-3.0-or-later
#ifndef TG_WS_RECORD_PUMP_H
#define TG_WS_RECORD_PUMP_H
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <wslay/wslay.h>

// Mirrors the currently pinned Screen Cast H.264 contract only. Never accept NV12-sized records.
#define TG_WS_MAX_AU (4194304u + 256u)
#define TG_WS_MAX_RECORD (20u + TG_WS_MAX_AU)
struct tg_ws_record_pump {
    int raw_fd;
    uint8_t header[8];
    size_t have,offset,remaining;
    uint64_t started_ms;
    bool active,generated,waiting_source,failed;
};
void tg_ws_record_pump_init(struct tg_ws_record_pump *p,int raw_fd);
// raw_fd MUST be nonblocking. 1 = queued one WS message, 0 = wait/active,
// -1 = malformed or IO failure (tear down socket), 2 = clean raw EOF at record boundary.
int tg_ws_record_pump_prepare(struct tg_ws_record_pump *p,wslay_event_context_ptr ws,uint64_t now_ms);
// Deadline independent of incremental progress; caller also tracks stalled network writes.
bool tg_ws_record_pump_expired(const struct tg_ws_record_pump *p,uint64_t now_ms,uint64_t max_ms);
// One complete v5 client record, no arbitrary forwarding. H.264 only.
bool tg_ws_client_record_valid(const uint8_t *bytes,size_t n,bool waiting_helo);
#endif
