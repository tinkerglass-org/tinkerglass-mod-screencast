# Issue #3: direct browser transport, host experiment only

**There is nothing to install on goggles.** This opt-in test is isolated from the mod build and manifest. It does not start the existing bridge, connect to any device address, attempt discovery, or alter USB/TCP or the PWA. The only listeners are random IPv4 loopback ports; the test closes both afterwards. The video is generated on the host. This is a feasibility test, not a feature release.

## What was proven

On an Apple Silicon Mac, Node 26.13.0, FFmpeg 9.0.2 with libx264, and stock Chrome 159.0.8154.113 in a disposable, sandboxed profile, a page on **one loopback origin** connected to **another loopback origin** with the native browser WebSocket API. No desktop forwarding bridge was in the path. Chrome parsed Screen Cast v5 records with this checkout's unchanged `web/wire.ts` (types stripped, SDK limit supplied by a test shim), decoded six synthetic 320x180 H.264 frames at 10 fps (IDR/P/P/IDR/P/P) and matched green pixels, dimensions, sequence numbers and timestamps. The host generated the fixture once per test; nothing was re-encoded in transit.

Both sides used the full v5 length prefix and tag **inside each binary WebSocket message**, one message per record including commands. The browser generated the HELO nonce; INFO echoed it. PING/PONG, STAT, QUIT and DONE completed. The server requires the exact test origin, Host, path and subprotocol; tests reject missing or wrong origins, a mismatched Host, wrong path or subprotocol, text commands, commands over 28 bytes, non-H.264 requests and a concurrent second client. A disconnected client releases the slot. The experiment has a bounded send backlog, bounded HTTP headers, a fixed run deadline and no WebSocket compression; it does not exercise every limit under load.

To reproduce, from this directory, with Node 24+ that supports type stripping, FFmpeg with libx264 and Chrome installed:

    npm ci --ignore-scripts --no-audit --no-fund
    npm test

The dependencies are pinned here, not in the module build. For an alternate installed Chrome binary set `CHROME_BIN` to its path. No browser binary is downloaded by the tests. The three tests passed on the Mac above. A preliminary 64x48 fixture did not decode with the initial Chrome configuration; the verified result is for the 320x180 fixture, not every H.264 configuration.

## Before implementing a device transport

1. **Agree on framing and authorization.** Issue [#3](https://github.com/tinkerglass-org/tinkerglass-mod-screencast/issues/3) is a proposal, not an accepted upstream design. Candidate: a distinct off-by-default LAN WebSocket listener, exact v5 records, H.264 only and the `tg-screencast.v5` subprotocol. Never change the existing TCP port, discovery response or USB behavior. The subprotocol and HELO nonce are *not* credentials. Origin allowlisting protects browser access, not against other LAN applications. For an actual device listener, require an explicit on-device enable/pairing step, a short-lived session secret, strict Origin and Host validation, and an isolated trusted LAN. Do not log secrets or put them in URLs; plain ws is not confidential on the LAN. Select the authorization protocol with maintainers before changing the device or viewer.
2. **Protect the existing active stream.** `bridge/screencast_bridge.c` uses worker slots plus one shared caster reservation; its write path sends a packed header, metadata and frame in separate writes. A direct WebSocket transport cannot just prepend a frame header to *each write*. It must preserve the record boundary, maintain the existing partial-write/timeout behavior, use the same caster slot as TCP, release it on link loss/disable, and never block the original data path. Before any target build, use a well-maintained small WebSocket implementation appropriate to the SDK; this Node fixture is deliberately not a firmware dependency. Validate memory, handshake and write budgets against the target, and test link changes, cancellation and repeated/slow clients using a fake source.
3. **Prove the browser/deployment boundary separately.** Both origins in this test are loopback (potentially trustworthy). This does **not** establish that the real cached HTTPS Pages PWA can open plain ws on a private IPv4 hotspot/LAN. It does not test Chrome's local network permission, browser policies, offline reload, iOS/Safari/Firefox, or a full 1080p stream at the goggles' bitrate. See [Chrome local network access documentation](https://developer.chrome.com/docs/modern-web-guidance/guides/security/local-network-access). Next, test an explicitly approved non-goggle LAN stand-in with a real cached HTTPS viewer, a fresh browser profile, user-granted/denied local permissions, no trust/security-bypass flags, and bridge fallback. A successful loopback test is not a substitute.
4. **No hardware conclusion.** There is no device binary, new service on the goggles, changed manifest, impact measurement, or safety guarantee here. Test the direct-viewer adapter and the proposed native transport on a host with fixtures before considering any device integration. Hardware installation is a separate decision and is outside this spike.

Upstream baseline: `1fee502` (Screen Cast 0.5.0). Existing license and notices remain in the repository.

## Stage 2: real Pages origin and browser permission (passed)

Tested separately from physical hardware on the same Mac with Brave 158.1.100.59 (Chromium 158.0.8127.92) and Chrome 159.0.8154.113. The modified viewer lives in the separate local checkout `~/Projects/tinkerglass-viewer-ws-issue3`, branch `spike/issue3-direct-viewer`, commit `a171068`. It reuses the actual viewer's H.264 decoder and canvas rendering pipeline; direct viewing is an explicitly selected experimental mode, with no automatic fallback or discovery.

The `pages-gate.test.mjs` test starts the same synthetic source, listening on a random port only on the Mac's private IPv4 Wi-Fi interface and accepting only connections whose peer address is that same address. It opens the **real published GitHub Pages PWA** in a disposable, sandboxed browser profile (genuine TLS; no security bypass). It checks that four downloaded/cached files match the viewer baseline `8da0f4c` byte for byte, replaces those four files only in that test profile's Cache Storage, and uses the original deployed service worker when reloading. The public Pages origin is blocked after this load and an uncached request is verified to fail. The browser's normal local-network permission is then set to denied (no WebSocket upgrade accepted, useful UI error, no automatic bridge requests) and granted (decoded green pixel on a visible 320x180 PWA canvas over native WebSocket). Removing the tile sends QUIT; the fixture closes its listeners and the test discards the profile.

The test does not route any connection to hardware. Both endpoints still run on one Mac; the private IP boundary is real but no second physical Wi-Fi machine was available. Offline is simulated as the Pages site becoming unreachable, not Wi-Fi or the entire internet disconnected. No hardware throughput, real encoding parameters, native device runtime, permissions on Safari/iOS, or authentication implementation are established. The initial preliminary failure was a cache version mismatch (the deployed worker uses `v0.1.0` rather than the development cache name); the rerun with the actual cache version passed. Existing three tests also passed again, and the viewer's 11 unit tests passed.

Reproduce the additional gate after the previous host setup, with the separate viewer checkout in place:

    VIEWER_DIR="$HOME/Projects/tinkerglass-viewer-ws-issue3" node --test pages-gate.test.mjs

Requires internet for the initial genuine GitHub Pages load and a Mac with a private IPv4 on en0; uses installed Brave by default, or set `BROWSER_BIN` to an installed Chrome executable. The fixture accepts no arbitrary IP, contains only FFmpeg-generated images, and does not request access to goggles. Before any production implementation, retain the previous device lifecycle, pairing, limits, and native host test requirements. Do not install or deploy this spike on any hardware.

## Stage 3: separate physical LAN peer, 1080p (passed)

The simulator now has independent source in the standalone `websocket-video-simulator` repository on the Mac (initial verified project commit `599880c`). No module/SDK code is copied into it. The desktop bridge and goggles were not involved.

An unprivileged transient Debian 13 LXC on the user's Proxmox machine (one CPU, 512 MiB RAM, 3 GiB disk) served a four-second FFmpeg-generated 1080p30 test pattern at a target 12 Mb/s, nominal clip payload 13.477 Mb/s. Debian's Node 20.19.2 ran the simulator with exact Pages Origin and Mac peer allowlists. The Mac used Brave 158.1.100.59 over its actual Wi-Fi link. `peer-gate.test.mjs` extends the earlier real Pages cached-shell test, inspecting wire sequence numbers, video payload bytes and actual canvas draws, without retaining video.

- Actual HTTPS origin and real service worker, four verified original asset hashes. Local experimental cache replacement in a disposable profile only; Pages requests blocked after caching.
- Denied permission: useful UI error, no received video, zero accepted simulator connections during denial. Manual bridge fallback stays available, no automatic bridge requests.
- Granted permission: 1920×1080 at 30 fps rendered on the actual experimental PWA.
- Measured 11.99 s: 356 received FRAMs, 356 canvas renders, 19,926,587 bytes H.264 payload, 29.69 fps, 13.29 Mb/s, zero sequence gaps, viewer Drop 0 and peak 14.43 Mb/s.
- Full session: 361 frames / 20,317,493 H.264 bytes / 12.18 s; final simulator counters accepted=1, quits=1, slowClients=0. The viewer sent QUIT on removing the last tile. The temporary server then shut down.
- The owned CT was destroyed after identifying its hostname, disk and no snapshots. The original guests' IDs/states were unchanged, the ID is free again, no permanent PVE change.

To reproduce only against an intentionally created and identified synthetic peer (never goggles), launch the standalone simulator in experimental TinkerGlass mode, with an explicit same-LAN bind, allowlisted testing Mac peer and exact Pages origin, 1080p30. Use the actual simulator port:

    STANDIN_ADDRESS=192.168.10.2:47803 node --test peer-gate.test.mjs

The example uses a generic private IP: replace only with the verified disposable simulator's address. The test expects the unchanged viewer experiment at commit `a171068`; the baseline Pages resources are from `8da0f4c`. Do not deploy the local viewer experiment or assume the simulator supports production pairing. The final standalone commit adds close/header deadline hardening and extra protocol tests after the LAN run; final 9/9 project tests passed. This is separate physical LAN browser playback evidence, not native goggles resource, encoder, link-loss or installation safety validation.

Next gate for any actual module PR remains a **host-only** native transport design and fake-source lifecycle/resource testing against the SDK, with maintainers' agreement on framing, port, authentication/pairing and permissions. Do not fork/publish a module implementation or connect to real goggles based on this evidence alone.

## Stage 4: Auto by private IP and existing .local hostname (passed)

The viewer's next isolated commit `37b42a1` adds an explicit Auto Connect action: one private IPv4 or exactly one known single-label `.local` hostname, no port or protocol selection. It checks user permission and attempts one fixed candidate endpoint (port 47803, the simulator's provisional port, `/v1/cast`, `tg-screencast.v5`). A matching INFO nonce is necessary. No network scans, arbitrary DNS targets, credential transmission or silent automatic bridge fallback; pre-upgrade WebSocket errors cannot distinguish server refusal from an unavailable service. Existing bridge defaults and access rules are unchanged.

`auto-gate.test.mjs` uses the real Pages origin and service-worker shell, verifies five baseline assets, then loads the local prototype changes into a disposable Brave profile. With the Pages origin unavailable, denied local-network permission resulted in zero accepted sessions; both the actual private IPv4 and genuine existing `.local` hostname of the testing Mac worked with permission granted, decoded synthetic video and sent QUIT. The simulator branch adds the explicit Host alias option (published in the [standalone simulator](https://github.com/szkocot/websocket-video-simulator) commit `62dc38b`); the exact origin, private peer and bound-port checks remain enforced. The test only binds the testing Mac's own Wi-Fi address and accepts that same peer. It never creates or queries a goggles address; it proves connecting to a known name, **not automatically discovering names/devices**. There is no device DNS-SD advertisement or browser-level mDNS enumeration today.

To run this host-only test with the two checkouts at the appropriate revisions and no process on the provisional simulator port:

    VIEWER_DIR="$HOME/Projects/tinkerglass-viewer-ws-issue3" SIMULATOR_DIR="$HOME/Projects/websocket-video-simulator" node --test auto-gate.test.mjs

An initial test's cleanup used the old fixture API name; after correcting it, the full test reran successfully and the final listener closed normally. Real unchanged Go bridge regression and 18 viewer unit tests also passed: using just a temporary official Go toolchain, the Go tests and original full browser smoke in Brave and Chrome confirmed offline reload, token auth, mirrors sharing one TCP connection, cropping, compact metrics and QUIT. See the viewer's `docs/issue3-direct-spike.md` for direct mode, permission/fallback limitations and remaining production gates.
