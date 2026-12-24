# Portable WebSocket handshake and pairing utilities (compile-only target probe)

This isolated branch replaces the host experiment's dynamic libcrypto dependency. It still is a fixture server, not a Screen Cast module or a program to install on goggles. The API28 binary must never be treated as a module.

## Provenance and license

The only hashing here is SHA-1 over the *known public RFC 6455 WebSocket handshake input*, not authentication or encryption. We reuse reviewed permissive source from [libwebsockets v4.5.8, fbb0baf6af9c4324f0f1591734c78b0089b599d4](https://github.com/warmcat/libwebsockets/tree/fbb0baf6af9c4324f0f1591734c78b0089b599d4):

- `sha1.c`: WIDE Project BSD-3-Clause implementation from `lib/misc/sha-1.c`; algorithm unchanged, private library include replaced with standard headers/compiler byte-order definitions and a uint-width assertion.
- `base64.c`: standard encoder only from `lib/misc/base64-decode.c`, Bob Trower's MIT notice retained. No private headers or unused decoder.
- `timing.c`: fixed-length `lws_timingsafe_bcmp` from `lib/core/libwebsockets.c`, Andy Green's MIT notice retained.

The public parser dependencies remain pinned wslay and picohttpparser as documented in the previous stage. Pairing uses one random 256-bit bearer value from the OS CSPRNG, then constant-length comparison and one-use atomic state. Android's public API28 `getrandom(..., GRND_NONBLOCK)` retries interrupted reads with a fixed limit and fails closed if entropy is unavailable; the Mac test uses `arc4random_buf`. The portable helper does not implement a password hash, key exchange, encryption or custom authentication cryptography. Plain WS still provides no confidentiality or active peer authenticity.

## Build evidence

After operator acceptance of the official Android SDK License Agreement, Google Android NDK r30 LTS (30.0.16248370) was downloaded from the [official source](https://developer.android.com/ndk/downloads), with exact published DMG size 1,072,970,961 and SHA1 `48591224b6657f46eebbc9d95d4af09bbed8d107` verified. It was installed in a new standard side-by-side SDK directory, with no global settings/other toolchain changes. Its universal Darwin clang runs natively on ARM64 and provides the aarch64 API28 sysroot. The exact upstream Screen Cast CI SDK pin `27ce5cb5b4efb7c64e112eaace8b85d094d12366` reports SDK 1.5.0. Baseline upstream commit `1fee502` manifest and panel validated, official standalone baseline `tg dev pack` succeeded (no device operations). The baseline archive is 1,402,041 bytes and SHA256 `214137ada343c067ddf83d146588f8a247bde90cb1e5d665c2220a64bb62f426`, includes only Screen Cast 0.5.0 executable/assets/panel, and its original 57,472-byte executable is AArch64 API28 ELF with libc/libdl/libm. This local build is **unchanged upstream**, not an implementation artifact or approved install. Portable upstream tests in the pinned SDK: 64 passed and 26 Linux-only skipped (Docker daemon not running).

The public NDK API28 sysroot provides `getrandom` but no public `libcrypto.so` development stub. The new `build-host.sh` no longer links OpenSSL. Its fixed RFC handshake vector/canonical padding/unit checks and complete native 17-test sanitizer suite passed again. The second script `build-api28-probe.sh` compiles the same fixture + parser + portable utilities to AArch64 Android API28, confirms ELF architecture and Android note, and links only public libc and libdl. Target executable ~46 KiB, not stripped, a compile-only fake-source probe. It was not run on the goggles, and its size is not the eventual module's footprint.

Use the two original clean pinned parser source checkouts:

```sh
WSLAY_SOURCE=/path/to/wslay PICOHTTP_SOURCE=/path/to/picohttpparser ./build-host.sh
node --test native.test.mjs

ANDROID_NDK_HOME=/path/to/verified/ndk \
  WSLAY_SOURCE=/path/to/wslay PICOHTTP_SOURCE=/path/to/picohttpparser ./build-api28-probe.sh
```

All files remain in the isolated experiments folder. The original host experiment at commit `a049347` recorded the initial libcrypto-based build/test; this branch is the separately reviewed portability step.
