// SPDX-License-Identifier: AGPL-3.0-or-later
#ifndef TG_WS_PAIR_GRANT_H
#define TG_WS_PAIR_GRANT_H
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>

enum tg_ws_grant_state { TG_WS_GRANT_ARMED=1,TG_WS_GRANT_USED,TG_WS_GRANT_DISABLED };
struct tg_ws_pair_grant {
    // Must reside in process-shared memory. Digest and expiry are immutable while any WS
    // worker exists; the owning parent only clears/replaces the grant after all are reaped.
    atomic_int state,attempts;
    uint64_t expires_ms;
    uint8_t digest[32];
};
bool tg_ws_grant_init_digest(struct tg_ws_pair_grant *g,const uint8_t digest[32],uint64_t expires_ms);
bool tg_ws_grant_consume(struct tg_ws_pair_grant *g,const uint8_t token[32],uint64_t now_ms);
void tg_ws_grant_disable(struct tg_ws_pair_grant *g);
#endif
