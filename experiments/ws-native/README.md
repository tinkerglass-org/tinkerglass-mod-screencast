# Stage 5: native WebSocket transport, host experiment only

**Nothing here is a goggles module or firmware build.** This native C experiment runs only on a development host, listens only on 127.0.0.1 and only after the explicit `--loopback-experiment` flag, chooses an ephemeral port, accepts locally generated silent H.264 fixture data, and exits by an absolute deadline or a local signal. It never references DJI media libraries, devices, ADB, the real Network mod, or the real Screen Cast bridge. It is not a production-ready server.

## Build and verification

The fixture now uses the same pinned vendored parser/crypto sources as the separate experimental module candidate under `bridge/ws`. Neither the fixture nor the module has run on a device:

- [wslay](https://github.com/tatsuhiro-t/wslay), commit `0e7d106ff89ad6638090fd811a9b2e4c5dda8d40`, MIT. Small C framing/event parser that explicitly validates the server's client-mask requirement and assembled message lengths. Its pinned upstream HEAD is from 2022 and old CMake warns about future compatibility, so maintenance and security review are mandatory before selecting it for production.
- [picohttpparser](https://github.com/h2o/picohttpparser), commit `dd573d8fa9264c646a400e96ce9f07dea6f156e4`, MIT (dual licensed MIT/Perl). Strict HTTP request bounds and policy checks are applied in our code after parsing.
- The original host build at a049347 used OpenSSL 3 libcrypto. This separate portability branch uses the reviewed source excerpts and public OS RNG in [portable/README.md](portable/README.md) instead; it no longer links libcrypto. None of these builds implement TLS.
- The previous `experiments/ws-host` Node dependencies (ws, Playwright) and host FFmpeg with libx264 generate the synthetic test input and exercise the server. No recorded video is needed.

An initial examination of libwebsockets 4.5.8 source found the server parse path taking an unmasked-data branch rather than an obvious mandatory-mask rejection. That was a reason to compare libraries, not a confirmed vulnerability disclosure or a test of that alternative. The selected wslay path rejects unmasked client frames in the actual loopback tests.

From this directory, build against the checked-in source. The script does not fetch or install anything:

```sh
./build-host.sh
node --test native.test.mjs
```

Install pinned Node harness dependencies in `../ws-host` with `npm ci --ignore-scripts`. If needed, choose an installed Chrome or Brave binary with `CHROME_BIN`. No browser downloads or persistent user profile changes. The test binary uses Clang `-Wall -Wextra -Wpedantic -Werror`, ASan and UBSan, and the library/parser C sources are instrumented. The original host-installed libcrypto was a dynamic external dependency and not itself instrumented; the portable build instruments its source utilities as well. No sanitizer errors were seen; this is not a formal security audit or leak proof.

## Candidate wire transport

Path `/v1/cast`, exact subprotocol `tg-screencast.v5`. Binary messages each carry a complete v5 length-prefixed record. This agrees with the viewer/simulator test framing but adds an **experimental pairing prelude**, before an existing v5 HELO:

1. Operator explicitly enables the fixture and is issued one token locally (the private test child stdout pipe delivers it to the harness, not a public log or URL). HTTP Upgrade requires exact configured Origin, exact listener Host and actual loopback source; no arbitrary host, path, extensions, HTTP bodies or Authorization credentials.
2. First binary message is `PAIR`, body exactly 32 opaque random bytes (length prefix is 36). Pairing is single-use, time-limited, scoped to this server instance/Origin/Host/local peer, and invalidated after three incorrect attempts. On success `PAOK` is a record with empty body. Malformed, expired, wrong and replayed tokens fail closed. No source/caster is claimed by upgrade or pairing alone.
3. Next is the ordinary v5 HELO request. The server verifies version, H.264-only format, no scale or fps override, and attempts a single atomic caster reservation. Only then send nonce-echo INFO and timestamped FRAMs. PING/PONG, STAT, QUIT and DONE follow the existing record format. QUIT drains DONE prior to a close handshake. Unexpected commands and malformed frames end the session.
4. This proof accepts the test page's explicit origin and loopback peer only. The current unpaired experimental viewer and public simulator do **not** implement this PAIR prelude; the browser test explicitly pairs, then uses the real upstream v5 Reader and WebCodecs. Production pairing format must be agreed upstream.

**Plain ws does not encrypt anything.** A random, short-lived one-use token is a local authorization experiment; it does not prevent LAN eavesdropping, active interception/races or spoofing by non-browser software. Origin/IP restrictions are not strong device authentication. Before any real network integration, require explicit local/on-device enable and pairing, scope and expire a grant, protect the endpoint and channel (authenticated secure transport / a reviewed threat model), prevent bridge tokens or pairing values from being sent to arbitrary or unverified endpoints, and avoid tokens in URL/storage/logs. Browsers may include ambient same-host cookies in ordinary WS handshakes; the app must not rely on them and the device endpoint should have no cookie-based credentials.

## Deliberate bounds in the experiment

- IPv4 loopback only, ephemeral port, four connection slots, fixed 4096-byte HTTP buffers, at most 32 headers per request, two-second absolute header/PAIR/HELO deadlines; no pipelined HTTP+WS bytes.
- wslay validates masks, RSV bits, fragmented/control rules and assembled message size. Maximum message 125 bytes (standard WS control bound); application records at most 40 bytes. Valid small fragmentation and interleaved ping are allowed; malformed frames fail closed. Some lower-level malformed control errors result in an empty close body or connection close, not necessarily a particular Close status.
- Fixed receive budget of 512 bytes and transmit budget of 8192 bytes per service pass; app queue max four messages and 1 MiB + 1024 bytes total; control-burst queue high-water disconnect at eight. Library's transient automatic-control queue may accumulate within one receive budget, then is checked. No unbounded streaming queue and no skipping a delta picture while keeping the session going; a stalled writer is disconnected after a 500 ms absolute stall. This is a conservative host policy, not tuned throughput for a device.
- Synthetic fixture input <=2 MiB / at most 120 pictures, access-unit size <=1 MiB, 320×180 at 10 fps, 15-second session maximum and 25-second server maximum; no re-encoding.
- An atomic reservation owned by the valid stream, released only by its owner on graceful end, peer loss, error, interruption and process shutdown. A fake pre-existing TCP owner blocks a new WS caster and remains unmodified. Reserve **only** after valid paired HELO; the model is conceptually analogous to the upstream shared caster, not actual mixed USB/TCP integration.

## Test results (Apple Silicon Mac)

The complete 17-test suite passed on Chrome 159.0.8154.113 using the sanitizer-instrumented host binary. The real-browser case also passed independently on the installed Brave (Chromium 158.0.8127.92), six decoded 320×180 green pictures each, including IDR/P/P cadence, exact sequences, matching nonce, PONG and QUIT/DONE. Negative tests include wrong/missing Origin, wrong Host and protocol, wrong path, duplicate HTTP headers, header cap, four pending slots, pairing expiry/replay/wrong token/attempt limit and competing clients, HELO before PAIR, unmasked data, reserved bits, valid fragment+control interleave, malformed continuation/fragmented control/oversized control and accumulated fragments, text messages, control-ping queue burst, unpaired/header timeout, fake TCP busy owner, abrupt disconnect, deterministic write-stall fault injection, session timeout and local host shutdown. The first implementation exposed a genuine DONE/Close drain ordering flaw; fixing it and allowing a bounded close handshake made teardown tests pass. No physical goggles were used.

## Integration is a separate engineering gate

The actual upstream bridge uses forked workers and a shared atomic `g_caster` reservation, and raw `send_record()` sends the length/tag, fixed metadata and payload in several separate writes. A production adapter must send a *whole record* as one WebSocket message, not wrap each write. It must preserve the bridge's real raw TCP and USB paths, its bridge lock/takeover and child-reaping semantics, network grant/address-loss checks and stop behavior. Do not initialize a media receiver on HTTP upgrade or PAIR; the existing shared caster is acquired only after validated, authorized HELO. Integrate with its actual cleanup/watchdog/partial-write policies, not the simplified host model. Device bitrate/frame limits, Android NDK (bionic API 28), dependency/linkage/SDK compatibility, and latency/CPU/memory safety at target resolution remain unknown. The original host binary was about 404 KiB instrumented, plus dynamic libcrypto; the separate portable branch has a compile-only API28 fixture probe. Neither is the device module footprint. The separate candidate branch implements that adapter; see ../../docs/browser-cast-experiment.md for its safety contract and test gates. Neither this fixture nor its API28 probe is a module installer.

For hostname convenience, [Network mod PR #6](https://github.com/tinkerglass-org/tinkerglass-mod-network/pull/6) is a possible future candidate for resolving a configured `<hostname>.local`. As checked at this point it is unmerged, not proven on goggles, and advertises mDNS A/ANY rather than DNS-SD service records. The viewer already demonstrated explicit known-.local resolution, not service enumeration. A future module must remain usable by private IP and use hostname behavior only if that Network feature is accepted and independently validated. No subnet scanning or speculative service browsing is part of this proof.
