// SPDX-License-Identifier: AGPL-3.0-or-later
#include "pair_grant.h"
#include "portable/portable.h"
#include <string.h>

bool tg_ws_grant_init_digest(struct tg_ws_pair_grant *g,const uint8_t digest[32],uint64_t expires_ms){
    atomic_init(&g->attempts,0);atomic_init(&g->state,TG_WS_GRANT_DISABLED);
    if(!atomic_is_lock_free(&g->attempts)||!atomic_is_lock_free(&g->state))return false;
    memcpy(g->digest,digest,32);
    g->expires_ms=expires_ms;
    atomic_store_explicit(&g->state,TG_WS_GRANT_ARMED,memory_order_release);
    return true;
}
void tg_ws_grant_disable(struct tg_ws_pair_grant *g){
    int armed=TG_WS_GRANT_ARMED;
    (void)atomic_compare_exchange_strong(&g->state,&armed,TG_WS_GRANT_DISABLED);
}
bool tg_ws_grant_consume(struct tg_ws_pair_grant *g,const uint8_t token[32],uint64_t now_ms){
    if(atomic_load_explicit(&g->state,memory_order_acquire)!=TG_WS_GRANT_ARMED)return false;
    if(now_ms>=g->expires_ms){tg_ws_grant_disable(g);return false;}
    uint8_t digest[32];
    bool good=tg_ws_token_digest(token,digest)&&tg_ws_token_equal(digest,g->digest);
    tg_ws_clear(digest,sizeof digest);
    if(!good){
        if(atomic_fetch_add(&g->attempts,1)>=2)tg_ws_grant_disable(g);
        return false;
    }
    int armed=TG_WS_GRANT_ARMED;
    return atomic_compare_exchange_strong(&g->state,&armed,TG_WS_GRANT_USED);
}
