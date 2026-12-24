// SPDX-License-Identifier: AGPL-3.0-or-later
#ifndef TG_SCREENCAST_WS_TRANSPORT_H
#define TG_SCREENCAST_WS_TRANSPORT_H
#include "pair_grant.h"

#define TG_CAST_WS_PORT 47803
#define TG_CAST_WS_PAIR_MS 60000u
struct tg_ws_transport;
// Takes ownership of accepted socket in all cases. Returns a raw v5 stream fd
// for the existing session() over a bounded socketpair, or -1. The IO worker
// performs all WS/pairing work while the tracked child owns the existing source.
int tg_ws_transport_start(int network_fd, const char *ip, int port, const char *alias,
                          const char *origin,struct tg_ws_pair_grant *grant,
                          struct tg_ws_transport **out);
// Close the raw fd first (after the existing close_stream); worker drains DONE,
// closes with a bounded handshake, and exits. A forked child is the only owner.
void tg_ws_transport_join(struct tg_ws_transport *transport);
#endif
