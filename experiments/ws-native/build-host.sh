#!/bin/sh
# Host-only experiment. Build against the same pinned vendored code as the candidate.
set -eu
cd "$(dirname "$0")"
mkdir -p build
w=../../bridge/ws
common="-std=gnu11 -g -O1 -Wall -Wextra -Wpedantic -Werror -pthread -fsanitize=address,undefined -fno-omit-frame-pointer -DHAVE_ARPA_INET_H=1 -DHAVE_NETINET_IN_H=1"
includes="-I$w -I$w/portable/tinycrypt/include -I$w/vendor/wslay/include -I$w/vendor/pico"
portable="$w/portable/portable.c $w/portable/sha1.c $w/portable/base64.c $w/portable/timing.c $w/portable/tinycrypt/sha256.c $w/portable/tinycrypt/utils.c"
vendor="$w/vendor/wslay/wslay_event.c $w/vendor/wslay/wslay_frame.c $w/vendor/wslay/wslay_net.c $w/vendor/wslay/wslay_queue.c $w/vendor/pico/picohttpparser.c"
adapter="$w/record_pump.c $w/pair_grant.c $w/http_upgrade.c $w/ws_transport.c"
${CC:-clang} $common $includes native_ws.c "$w/http_upgrade.c" $portable $vendor -o build/native_ws
${CC:-clang} $common $includes portable/test_portable.c $portable -o build/portable_test
build/portable_test
${CC:-clang} $common $includes adapter/test_adapter.c $adapter $portable $vendor -o build/adapter_test
build/adapter_test
if [ "$(uname -s)" = Linux ]; then
  ${CC:-clang} $common $includes adapter/test_wslay_oom.c $vendor -Wl,--wrap=malloc,--wrap=calloc -o build/wslay_oom_test
  build/wslay_oom_test
fi
