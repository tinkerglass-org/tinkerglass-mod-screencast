#!/bin/sh
# Compile-only portability probe. Not an install operation.
set -eu
cd "$(dirname "$0")"
: "${ANDROID_NDK_HOME:?Use the verified installed Android NDK}"
if [ "$(uname -s)" = Darwin ]; then host=darwin-x86_64; else host=linux-x86_64; fi
tools="$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/$host/bin"
mkdir -p build
w=../../bridge/ws
common="--target=aarch64-linux-android28 -std=gnu11 -O2 -g0 -Wall -Wextra -Werror -pthread -ffunction-sections -fdata-sections -fstack-protector-strong -D_FORTIFY_SOURCE=2 -DHAVE_ARPA_INET_H=1 -DHAVE_NETINET_IN_H=1 -fPIE"
includes="-I$w -I$w/portable/tinycrypt/include -I$w/vendor/wslay/include -I$w/vendor/pico"
portable="$w/portable/portable.c $w/portable/sha1.c $w/portable/base64.c $w/portable/timing.c $w/portable/tinycrypt/sha256.c $w/portable/tinycrypt/utils.c"
vendor="$w/vendor/wslay/wslay_event.c $w/vendor/wslay/wslay_frame.c $w/vendor/wslay/wslay_net.c $w/vendor/wslay/wslay_queue.c $w/vendor/pico/picohttpparser.c"
adapter="$w/record_pump.c $w/pair_grant.c $w/http_upgrade.c $w/ws_transport.c"
ld="-Wl,--gc-sections,-z,max-page-size=4096,-z,relro,-z,now -fPIE -pie"
"$tools/clang" $common $includes native_ws.c "$w/http_upgrade.c" $portable $vendor $ld -o build/fixture-probe-aarch64-android28
"$tools/llvm-readelf" -h -d -n build/fixture-probe-aarch64-android28
"$tools/clang" $common $includes adapter/test_adapter.c $adapter $portable $vendor $ld -o build/fixture-adapter-probe-aarch64-android28
"$tools/llvm-readelf" -h -d -n build/fixture-adapter-probe-aarch64-android28
