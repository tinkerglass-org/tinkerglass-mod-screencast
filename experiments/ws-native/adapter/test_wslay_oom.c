// SPDX-License-Identifier: AGPL-3.0-or-later
// Linux host-only linker fault injection. Never compiled into the module.
#include <assert.h>
#include <stdbool.h>
#include <stdlib.h>
#include <wslay/wslay.h>
static bool fail_malloc,fail_calloc;
void *__real_malloc(size_t size);
void *__real_calloc(size_t count,size_t size);
void *__wrap_malloc(size_t size){if(fail_malloc){fail_malloc=false;return NULL;}return __real_malloc(size);}
void *__wrap_calloc(size_t count,size_t size){if(fail_calloc){fail_calloc=false;return NULL;}return __real_calloc(count,size);}
int main(void){
    struct wslay_event_callbacks callbacks={0};
    wslay_event_context_ptr ws=NULL;
    fail_calloc=true;assert(wslay_event_context_server_init(&ws,&callbacks,NULL)!=0);assert(ws==NULL);
    fail_malloc=true;assert(wslay_event_context_server_init(&ws,&callbacks,NULL)!=0);assert(ws==NULL);
    assert(wslay_event_context_server_init(&ws,&callbacks,NULL)==0);wslay_event_context_free(ws);
    return 0;
}
