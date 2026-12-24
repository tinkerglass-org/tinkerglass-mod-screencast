// The goggles-side bridge's session (bridge/screencast_bridge.c) with fake sources over a socketpair.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createSocket } from "node:dgram";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type AddressInfo } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as pause } from "node:timers/promises";
import { hello, Reader } from "../web/wire.ts";
import { device } from "../../../host/core/src/contract.ts";
import manifest from "../mod.json" with { type: "json" };
import { linuxC } from "../../../host/testing.ts";
import { tmpDir } from "../../../host/leftovers.ts";

const { after, before, test } = linuxC;

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../../..");
const TMP = tmpDir("screencast-bridge-");
const BIN = join(TMP, "bridge");
const DRONE = join(TMP, "drone");
before(() => {
  const cc = ["-O1", "-Wall", "-Wextra", "-Werror", "-std=gnu11", "-pthread", "-I", resolve(HERE, "../bridge"),
    "-I", join(ROOT, "device/sdk")];
  const ws = manifest.build.bins.screencast_bridge;
  const includes = ws.include.flatMap((name) => ["-I", resolve(HERE, "..", name)]);
  const sources = ws.src.filter((name) => name.startsWith("bridge/ws/")).map((name) => resolve(HERE, "..", name));
  const sanitizer = process.env.TG_SCREENCAST_SANITIZE === "1" ? ["-g", "-fsanitize=address,undefined", "-fno-omit-frame-pointer"] : [];
  execFileSync("cc", [...cc, ...sanitizer, ...ws.cflags, ...includes, "-o", BIN, resolve(HERE, "bridge_test.c"), resolve(HERE, "../bridge/net.c"), resolve(HERE, "../bridge/net_ask.c"), ...sources]);
  execFileSync("cc", [...cc, "-o", DRONE, resolve(HERE, "drone_test.c")]);
});
after(() => rmSync(TMP, { recursive: true, force: true }));

test("a stale HELO, a refused request and a changed request; the link stream and STAT's interval", () => {
  assert.equal(execFileSync(BIN, { timeout: 30000, stdio: ["ignore", "pipe", "ignore"] }).toString().trim(), "screencast bridge ok");
});

const loop = "127.0.0.1";
const reserve = async () => {
  const s = createServer().listen(0, loop);
  await once(s, "listening");
  return s;
};
const freePorts = async (n: number) => {
  const s = await Promise.all(Array.from({ length: n }, reserve));
  const ports = s.map((x) => (x.address() as AddressInfo).port);
  await Promise.all(s.map(async (x) => { const closed = once(x, "close"); x.close(); await closed; }));
  return ports;
};

let runs = 0;
function goggles() {
  const dir = join(TMP, `run${runs++}`);
  const conf = join(dir, "screencast.conf"), network = join(dir, "network.sh");
  mkdirSync(join(dir, "network"), { recursive: true });
  writeFileSync(network, `#!/bin/sh
case "$1" in
 status) if [ -f "$TG_RUN_DIR/slow" ]; then touch "$TG_RUN_DIR/checking"; while [ ! -e "$TG_RUN_DIR/gate" ]; do sleep 0.02; done; fi
  if [ -f "$TG_RUN_DIR/status" ]; then . "$TG_RUN_DIR/status"; else printf 'state=up\\ninterface=lo\\naddress=127.0.0.1\\nlink=wifi\\nmode=hotspot\\npid=22\\nstart=33\\n'; fi; echo configured=hotspot;;
 *) echo "$*" >> "$TG_RUN_DIR/unexpected"; exit 1;;
esac\n`, { mode: 0o700 });
  const env = { ...process.env, TG_CONFIG_FILE: conf, TG_NETWORK_BIN: network, TG_RUN_ROOT: dir, TG_RUN_DIR: dir };
  const log = join(dir, "bridge.log"), ready = join(dir, "ready");
  const logText = () => (existsSync(log) ? readFileSync(log, "utf8") : "no log");
  return {
    dir, env, log, ready, logText,
    /** the Home status file, "" when there is none */
    status: () => (existsSync(join(dir, "status")) ? readFileSync(join(dir, "status"), "utf8") : ""),
    save: (port: number, discovery: number | null) => {
      writeFileSync(conf + ".tmp", `port=${port}\ndiscovery=${Number(discovery !== null)}\ndiscovery_port=${discovery ?? 1}\n`);
      renameSync(conf + ".tmp", conf);
    },
    /** a tap in the menu */
    tap: () => spawn(BIN, ["--serve"], { env: { ...env, TG_LAUNCHED_BY: "menu" }, stdio: "ignore" }),
    /** a launch request, as from tg screencast or the panel */
    request: () => spawn(BIN, ["--serve"], { env: { ...env, TG_LAUNCHED_BY: "request" }, stdio: "ignore" }),
    /** tg screencast --serve (a request that names the network) and --stop */
    serve: () => spawn(BIN, ["--serve", "--network"], { env: { ...env, TG_LAUNCHED_BY: "request" }, stdio: "ignore" }),
    stop: () => spawn(BIN, ["--serve", "--stop"], { env: { ...env, TG_LAUNCHED_BY: "request" }, stdio: "ignore" }),
    until: async (why: string, ok: () => boolean, ms = 5000) => {
      const end = Date.now() + ms;
      while (!ok() && Date.now() < end) await pause(25);
      assert.ok(ok(), `${why}: ${logText()}`);
    },
  };
}

test("an empty port is the default without a log line; a bad one is logged", { timeout: 20000 }, async () => {
  for (const [value, logged] of [["", false], ["abc", true]] as const) {
    const g = goggles();
    writeFileSync(join(g.dir, "screencast.conf"), `port=${value}\ndiscovery=0\n`);
    const bridge = g.tap();
    const exited = once(bridge, "exit");
    try {
      await g.until("startup", () => existsSync(g.ready));
      assert.equal(g.logText().includes("not a port from 1 to 65535"), logged, g.logText());
    } finally {
      if (bridge.exitCode === null && bridge.signalCode === null) bridge.kill();
      await exited;
    }
  }
});

test("a serving bridge moves its listeners without dropping a viewer; a launch request replaces it with USB", { timeout: 20000 }, async () => {
  const [first, next, discovery] = await freePorts(3);
  const g = goggles();
  g.save(first, null);
  const bridge = g.tap();
  const exited = once(bridge, "exit");
  try {
    await g.until("startup", () => existsSync(g.ready));
    const waiting = `pid=${bridge.pid}\ntone=blue\nvalue=LAN\ndetail=Waiting for a viewer on ${loop}:${first}\nshort=On\npill=cast blue -\n`;
    const pinned = () => g.status().replace(/^(pid=\d+\n)start=\d+\n/, "$1");
    await g.until("Home: waiting", () => pinned() === waiting);
    assert.match(g.status(), /^pid=\d+\nstart=\d+\n/, "pinned with the process's start time (tg_status_self)");
    const viewer = connect(first, loop);
    const probe = createSocket("udp4");
    try {
      await once(viewer, "connect");
      viewer.write(hello(42, { format: "h264" }));
      await once(viewer, "data", { signal: AbortSignal.timeout(3000) });
      await g.until("Home: casting", () => g.status().includes("viewer="));
      assert.equal(pinned(), `pid=${bridge.pid}\ntone=green\nvalue=LAN\ndetail=1 watching\nshort=Casting\n` +
        `pill=cast green 1\nviewer=${loop}\tH.264\n`);
      g.save(next, discovery);
      await g.until("new UDP listener", () => g.logText().includes(`discovery on UDP ${discovery}`));
      const reply = once(probe, "message", { signal: AbortSignal.timeout(2000) });
      probe.send("TGD?", discovery, loop);
      assert.equal(String((await reply)[0]), `TGD! ${loop} ${next}\n`);
      const fresh = connect(next, loop);
      try { await once(fresh, "connect"); } finally { fresh.destroy(); }
      const old = connect(first, loop);
      try { await assert.rejects(once(old, "connect"), { code: "ECONNREFUSED" }); } finally { old.destroy(); }
      await once(viewer, "data", { signal: AbortSignal.timeout(2000) });
      const blocker = await reserve();
      const taken = (blocker.address() as AddressInfo).port;
      try {
        g.save(taken, discovery);
        await g.until("taken port reported", () => g.logText().includes(`cannot listen on TCP port ${taken}`));
      } finally {
        const freed = once(blocker, "close");
        blocker.close();
        await freed;
      }
      await g.until("freed port bound without a new save", () => g.logText().includes(`listening on ${loop} TCP ${taken}`));
      assert.equal(g.logText().split(`cannot listen on TCP port ${taken}`).length, 2, "a failure is logged once");
      await once(viewer, "data", { signal: AbortSignal.timeout(2000) });
    } finally { viewer.destroy(); probe.close(); }
    // No fake USB endpoints: the new bridge must attempt USB (and fail), not simply stop the old bridge and report success.
    const replacement = g.request();
    assert.equal((await once(replacement, "exit", { signal: AbortSignal.timeout(10000) }))[0], 1);
    assert.match(g.logText(), /mode usb \(asked\)/);
    assert.equal((await exited)[0], 0);
    assert.ok(!existsSync(join(g.dir, "network/unexpected")), "the network belongs to the switch");
    assert.ok(!existsSync(g.ready));
    assert.equal(g.status(), "", "stopped: Home shows the idle reading");
  } finally {
    if (bridge.exitCode === null && bridge.signalCode === null) bridge.kill();
    await exited;
  }
});

for (const [what, status] of [
  ["gives the link up", "printf 'state=down\\npid=0\\nstart=0\\n'"],
  ["cannot be asked", "exit 1"],
  ["does not answer", "exec sleep 30"],
]) test(`when the network mod ${what}, the bridge closes its listener and tells the viewer`, { timeout: 20000 }, async () => {
  const [port] = await freePorts(1);
  const g = goggles();
  g.save(port, null);
  const bridge = g.tap();
  const exited = once(bridge, "exit");
  try {
    await g.until("startup", () => existsSync(g.ready));
    const viewer = connect(port, loop);
    try {
      await once(viewer, "connect");
      const reader = new Reader(7);
      const done = new Promise<string>((ok, fail) => {
        viewer.on("data", (b: Buffer) => { for (const m of reader.push(new Uint8Array(b))) if (m.type === "done") ok(m.reason); });
        viewer.on("close", () => fail(new Error(`closed without DONE: ${g.logText()}`)));
      });
      viewer.write(hello(7, { format: "h264" }));
      await g.until("casting", () => g.logText().includes("casting the liveview stream"));
      // the address stays (DJI's Wi-Fi took the interface as it was): only the holder confirms the grant
      writeFileSync(join(g.dir, "network/status"), `${status}\n`);
      assert.equal(await done, "the bridge was stopped");
    } finally { viewer.destroy(); }
    assert.equal((await exited)[0], 0);
    assert.match(g.logText(), /does not confirm the link/);
    assert.equal(g.status(), "", "the grant ended: Home shows the idle reading");
    const refused = connect(port, loop);
    try { await assert.rejects(once(refused, "connect"), { code: "ECONNREFUSED" }); } finally { refused.destroy(); }
  } finally {
    if (bridge.exitCode === null && bridge.signalCode === null) bridge.kill();
    await exited;
  }
});

test("a USB bridge that does not exit is killed by its replacement; a tap stops a running bridge", { timeout: 30000 }, async () => {
  const g = goggles();
  const stuck = spawn(BIN, ["--hold-usb"], { env: g.env, stdio: "ignore" });
  const gone = once(stuck, "exit");
  try {
    await g.until("holder", () => existsSync(join(g.dir, "held")));
    const replacement = g.request();
    assert.equal((await once(replacement, "exit", { signal: AbortSignal.timeout(15000) }))[0], 1, g.logText());
    assert.equal((await gone)[1], "SIGKILL");
    assert.match(g.logText(), /mode usb \(asked\)/);
  } finally {
    if (stuck.exitCode === null && stuck.signalCode === null) stuck.kill("SIGKILL");
    await gone;
  }
  const [port] = await freePorts(1);
  g.save(port, null);
  const bridge = g.tap();
  const exited = once(bridge, "exit");
  try {
    await g.until("startup", () => existsSync(g.ready));
    const second = g.tap();
    assert.equal((await once(second, "exit", { signal: AbortSignal.timeout(10000) }))[0], 0);
    assert.equal((await exited)[0], 0);
  } finally {
    if (bridge.exitCode === null && bridge.signalCode === null) bridge.kill();
    await exited;
  }
});

test("a request that names the network serves it, replacing a running bridge, and --stop only stops", { timeout: 30000 }, async () => {
  const [port] = await freePorts(1);
  const g = goggles();
  g.save(port, null);
  const idle = g.stop();
  assert.equal((await once(idle, "exit", { signal: AbortSignal.timeout(5000) }))[0], 0, "nothing to stop");
  assert.ok(!existsSync(g.log) && !existsSync(g.ready), "a stop with no bridge starts nothing");
  const first = g.serve();
  const firstExit = once(first, "exit");
  let second: ReturnType<typeof g.serve> | undefined;
  try {
    await g.until("startup", () => existsSync(g.ready));
    assert.match(g.logText(), /mode network \(asked\)/);
    const viewer = connect(port, loop);
    try { await once(viewer, "connect"); } finally { viewer.destroy(); }
    second = g.serve();
    assert.equal((await firstExit)[0], 0, "a second request replaces the first, as any request does");
    await g.until("served again", () => existsSync(g.ready) && g.logText().includes(`listening on ${loop} TCP ${port}`));
    const secondExit = once(second, "exit");
    const stop = g.stop();
    assert.equal((await once(stop, "exit", { signal: AbortSignal.timeout(10000) }))[0], 0);
    assert.equal((await secondExit)[0], 0);
    assert.ok(!existsSync(g.ready));
    assert.equal(g.status(), "", "stopped: Home shows the idle reading");
    assert.ok(!existsSync(join(g.dir, "network/unexpected")), "the network belongs to the switch");
  } finally {
    for (const b of [first, second]) if (b && b.exitCode === null && b.signalCode === null) b.kill();
    await firstExit;
  }
});

test("--stop stops a bridge whose binary an install replaced", { timeout: 20000 }, async () => {
  const [port] = await freePorts(1);
  const g = goggles();
  g.save(port, null);
  const old = join(g.dir, "bridge");
  copyFileSync(BIN, old);
  const bridge = spawn(old, ["--serve", "--network"], { env: { ...g.env, TG_LAUNCHED_BY: "request" }, stdio: "ignore" });
  const exited = once(bridge, "exit");
  try {
    await g.until("startup", () => existsSync(g.ready));
    rmSync(old);
    const stop = g.stop();
    assert.equal((await once(stop, "exit", { signal: AbortSignal.timeout(10000) }))[0], 0);
    assert.equal((await exited)[0], 0, g.logText());
  } finally {
    if (bridge.exitCode === null && bridge.signalCode === null) bridge.kill();
    await exited;
  }
});

test("a connection that never says HELO does not keep a viewer out; a second viewer is refused until the first leaves", { timeout: 20000 }, async () => {
  const [port] = await freePorts(1);
  const g = goggles();
  g.save(port, null);
  const bridge = g.tap();
  const exited = once(bridge, "exit");
  const socks: ReturnType<typeof connect>[] = [];
  /** a viewer's first answer: "frame", or DONE's reason */
  const watch = async (nonce: number) => {
    const c = connect(port, loop);
    socks.push(c);
    await once(c, "connect");
    const reader = new Reader(nonce);
    const first = new Promise<string>((ok, fail) => {
      c.on("data", (b: Buffer) => {
        for (const m of reader.push(new Uint8Array(b))) if (m.type === "done" || m.type === "frame") ok(m.type === "done" ? m.reason : "frame");
      });
      c.on("close", () => fail(new Error(`closed: ${g.logText()}`)));
    });
    c.write(hello(nonce, { format: "h264" }));
    return { c, first: await Promise.race([first, pause(5000, "nothing", { ref: false })]) };
  };
  try {
    await g.until("startup", () => existsSync(g.ready));
    const idle = connect(port, loop);
    socks.push(idle);
    await once(idle, "connect");
    await g.until("the idle connection's session process", () => g.logText().includes("PC connected"));
    const a = await watch(1);
    assert.equal(a.first, "frame");
    assert.equal((await watch(2)).first, "another PC is already casting: one at a time");
    a.c.destroy();
    await g.until("the first viewer gone", () => g.logText().includes("session ended"));
    let next = "";
    for (let i = 0; i < 20 && next !== "frame"; i++) next = (await watch(3 + i)).first;
    assert.equal(next, "frame", g.logText());
  } finally {
    for (const c of socks) c.destroy();
    bridge.kill();
    await exited;
  }
});

test("a request that names the network fails without a link and never falls back to USB", { timeout: 20000 }, async () => {
  const g = goggles();
  g.save(47800, null);
  mkdirSync(join(g.dir, "network"), { recursive: true });
  writeFileSync(join(g.dir, "network/status"), "printf 'state=down\\npid=0\\nstart=0\\n'\n");
  const bridge = g.serve();
  assert.equal((await once(bridge, "exit", { signal: AbortSignal.timeout(10000) }))[0], 1);
  assert.match(g.logText(), /not serving: the network mod has no link to give/);
  assert.doesNotMatch(g.logText(), /mode usb/);
  assert.ok(!existsSync(g.ready));
  assert.equal(g.status(), "");
  const tapped = g.tap();
  const exited = once(tapped, "exit");
  try {
    await g.until("a tap still falls back to USB", () => g.logText().includes("mode usb (the network mod has no link to give)"));
  } finally {
    tapped.kill();
    await exited;
  }
});

test("a launch that fails before its own log says why in the running bridge's", { timeout: 20000 }, async () => {
  const g = goggles();
  writeFileSync(g.log, "1 an earlier bridge\n");
  writeFileSync(join(g.dir, "other"), "");
  linkSync(join(g.dir, "other"), join(g.dir, "bridge.lock"));
  const bridge = g.serve();
  assert.equal((await once(bridge, "exit", { signal: AbortSignal.timeout(5000) }))[0], 1);
  assert.match(g.logText(), /^1 an earlier bridge\n\d+ not serving: cannot use \S+bridge\.lock: not a regular file of its own\n$/);
});

test("an unknown argument is a usage error", async () => {
  const g = goggles();
  const bad = spawn(BIN, ["--serve", "--bogus"], { env: g.env, stdio: "ignore" });
  assert.equal((await once(bad, "exit", { signal: AbortSignal.timeout(5000) }))[0], 2);
});

test("connections at any rate write at most the per-minute quota of log lines (I7)", { timeout: 20000 }, async () => {
  const [port] = await freePorts(1);
  const g = goggles();
  g.save(port, null);
  const bridge = g.tap();
  const exited = once(bridge, "exit");
  try {
    await g.until("startup", () => existsSync(g.ready));
    // A connection the listen backlog cannot hold loses its SYN, and the kernel retries it only after 1 s: a client
    // that gives up after 100 ms and connects again does not make the test wait for a loaded machine.
    const deadline = Date.now() + 15000;
    for (let made = 0; made < 2 * device.screencast_net.log_lines_per_min;) {
      assert.ok(Date.now() < deadline, `${made} connections in 15 s: ${g.logText()}`);
      const c = connect(port, loop);
      try {
        const up = await Promise.race([once(c, "connect").then(() => true), pause(100).then(() => false)]);
        c.destroy();
        if (up) {
          await once(c, "close");
          made++;
        }
      } finally { c.destroy(); }
    }
    const lines = () => g.logText().trim().split("\n").length;
    await g.until("the quota reached", () => lines() >= device.screencast_net.log_lines_per_min);
    await pause(500);
    // each connection makes two or three lines: the quota, not the connections, sets how many reach the file
    assert.equal(lines(), device.screencast_net.log_lines_per_min, g.logText());
  } finally {
    bridge.kill();
    await exited;
  }
});

test("a slow link check does not hold up accepting a viewer or answering discovery", { timeout: 20000 }, async () => {
  const [port, discovery] = await freePorts(2);
  const g = goggles();
  g.save(port, discovery);
  const bridge = g.tap();
  const exited = once(bridge, "exit");
  const gate = join(g.dir, "network/gate");
  try {
    await g.until("startup", () => existsSync(g.ready) && g.logText().includes(`discovery on UDP ${discovery}`));
    writeFileSync(join(g.dir, "network/slow"), "");
    await g.until("a slow check running", () => existsSync(join(g.dir, "network/checking")), 3000);
    const t0 = Date.now();
    const viewer = connect(port, loop);
    const probe = createSocket("udp4");
    try {
      await once(viewer, "connect");
      viewer.write(hello(42, { format: "h264" }));
      const reply = once(probe, "message", { signal: AbortSignal.timeout(3000) });
      probe.send("TGD?", discovery, loop);
      await Promise.all([once(viewer, "data", { signal: AbortSignal.timeout(3000) }), reply]);
      const took = Date.now() - t0;
      // the check is still held at the gate: only a bridge that does not wait for it has answered by now
      assert.ok(took < 300, `served after ${took} ms while the check was held`);
    } finally { viewer.destroy(); probe.close(); }
  } finally {
    writeFileSync(gate, "");
    bridge.kill();
    await exited;
  }
});

test("a session process that survives SIGKILL keeps the bridge, and the rest of the shutdown goes on", { timeout: 30000 }, async () => {
  const [port] = await freePorts(1);
  const g = goggles();
  g.save(port, null);
  const bridge = spawn(BIN, ["--serve"], { env: { ...g.env, TG_LAUNCHED_BY: "menu", TG_TEST_STUCK_KIDS: "1" }, stdio: "ignore" });
  const exited = once(bridge, "exit");
  let viewer: ReturnType<typeof connect> | undefined;
  try {
    await g.until("startup", () => existsSync(g.ready));
    viewer = connect(port, loop);
    await once(viewer, "connect");
    await g.until("a session process", () => g.logText().includes("PC connected"));
    bridge.kill();
    await g.until("the bridge stopped serving", () => /session process\(es\) do not exit: staying/.test(g.logText()), 4000);
    assert.equal(bridge.exitCode, null, "the bridge, which holds bridge.lock, stays for the session process");
    const refused = connect(port, loop);
    try { await assert.rejects(once(refused, "connect"), { code: "ECONNREFUSED" }); } finally { refused.destroy(); }
    assert.match(g.logText(), /does not exit: killed/);
    assert.equal((await exited)[0], 0, g.logText());
    assert.match(g.logText(), /the last session process is gone/);
  } finally {
    viewer?.destroy();
    if (bridge.exitCode === null && bridge.signalCode === null) bridge.kill("SIGKILL");
    await exited;
  }
});

test("the drone source keeps its average rate with at most one frame of burst and stops without the fallback", () => {
  assert.equal(execFileSync(DRONE, { timeout: 30000, stdio: ["ignore", "pipe", "ignore"] }).toString().trim(), "drone source ok");
});

// Strict loopback-only browser-style WebSocket client. Unlike a browser, a host
// test can deliberately supply the wrong Origin, invalid token, or mask.
const wsPort = 47803;
const wsOrigin = "https://viewer.example";
const pairSecret = Buffer.alloc(32, 0x5a); // synthetic test credential only
const pairDigest = createHash("sha256").update(pairSecret).digest("base64url");
function pairLaunch(g: ReturnType<typeof goggles>, extraEnv: Record<string, string> = {}) {
  return spawn(BIN, ["--serve", "--network-ws", pairDigest, wsOrigin, "fixture.local"], {
    env: { ...g.env, ...extraEnv, TG_LAUNCHED_BY: "request" }, stdio: "ignore",
  });
}
function wsRecord(tag: string, body = Buffer.alloc(0)) {
  const b = Buffer.alloc(8 + body.length);
  b.writeUInt32BE(b.length - 4); b.write(tag, 4, "ascii"); body.copy(b, 8);
  return b;
}
class FixtureSocket {
  private remaining: Buffer = Buffer.alloc(0);
  private readonly stream;
  constructor(readonly socket: ReturnType<typeof connect>) {
    socket.setTimeout(5000, () => socket.destroy(new Error("fixture socket deadline")));
    this.stream = socket[Symbol.asyncIterator]();
  }
  async take(n: number) {
    while (this.remaining.length < n) {
      const r = await this.stream.next();
      if (r.done) throw new Error("fixture peer closed");
      this.remaining = Buffer.concat([this.remaining, r.value as Buffer]);
    }
    const b = this.remaining.subarray(0, n);
    this.remaining = this.remaining.subarray(n);
    return b;
  }
  async upgrade(origin = wsOrigin, host = `${loop}:${wsPort}`) {
    const key = Buffer.alloc(16, 0x3f).toString("base64");
    this.socket.write(
      `GET /v1/cast HTTP/1.1\r\nHost: ${host}\r\nOrigin: ${origin}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Protocol: tg-screencast.v5\r\n\r\n`);
    let head = "";
    while (!head.endsWith("\r\n\r\n") && head.length < 4096) head += (await this.take(1)).toString("ascii");
    if (head.startsWith("HTTP/1.1 101")) {
      assert.match(head, /Sec-WebSocket-Protocol: tg-screencast\.v5/i);
      assert.ok(head.includes(createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64")));
    }
    return head;
  }
  send(data: Uint8Array, opcode = 2, masked = true, fin = true) {
    assert.ok(data.length < 126);
    const mask = Buffer.from([1, 2, 3, 4]);
    const b = Buffer.alloc(2 + (masked ? 4 : 0) + data.length);
    b[0] = (fin ? 0x80 : 0) | opcode; b[1] = (masked ? 0x80 : 0) | data.length;
    if (masked) mask.copy(b, 2);
    for (let i = 0; i < data.length; i++) b[2 + (masked ? 4 : 0) + i] = data[i]! ^ (masked ? mask[i % 4]! : 0);
    this.socket.write(b);
  }
  async message() {
    const parts: Buffer[] = [];
    let opcode = -1;
    for (let i = 0; i < 2048; i++) {
      const h = await this.take(2), op = h[0]! & 15;
      let n = h[1]! & 127;
      assert.equal(h[1]! & 128, 0);
      if (n === 126) n = (await this.take(2)).readUInt16BE();
      else if (n === 127) n = Number((await this.take(8)).readBigUInt64BE());
      assert.ok(n <= 4194580);
      const b = await this.take(n);
      if (op >= 8) { if (op === 9) this.send(b, 10); else return { opcode: op, data: b }; continue; }
      if (opcode < 0) opcode = op; else assert.equal(op, 0);
      parts.push(b);
      if (h[0]! & 128) return { opcode, data: Buffer.concat(parts) };
    }
    throw new Error("too many WS fragments");
  }
  async record(tag: string) {
    for (let i = 0; i < 1000; i++) {
      const { opcode, data } = await this.message();
      assert.equal(opcode, 2, `expected ${tag}, got WS opcode ${opcode}`);
      assert.equal(data.readUInt32BE(), data.length - 4);
      if (data.toString("ascii", 4, 8) === tag) return data.subarray(8);
    }
    throw new Error(`missing ${tag}`);
  }
}
async function wsConnect(socks: ReturnType<typeof connect>[]) {
  const socket = connect(wsPort, loop);
  socks.push(socket);
  await once(socket, "connect");
  return new FixtureSocket(socket);
}
async function rawFrame(port: number, socks: ReturnType<typeof connect>[], nonce = 723) {
  const socket = connect(port, loop);
  socks.push(socket);
  await once(socket, "connect");
  const w = new FixtureSocket(socket);
  socket.write(hello(nonce, { format: "h264" }));
  for (let i = 0; i < 100; i++) {
    const pre = await w.take(8);
    const data = await w.take(pre.readUInt32BE() - 4);
    if (pre.toString("ascii", 4, 8) === "FRAM") { assert.ok(data.length > 12); return socket; }
  }
  throw new Error("no raw frame");
}

test("experimental WS is off by default; pairing cannot take over a running legacy bridge", { timeout: 15000 }, async () => {
  const [port] = await freePorts(1);
  const g = goggles(); g.save(port, null);
  const bridge = g.serve(), exited = once(bridge, "exit"), socks: ReturnType<typeof connect>[] = [];
  try {
    await g.until("startup", () => existsSync(g.ready));
    const socket = connect(wsPort, loop); socks.push(socket);
    await assert.rejects(once(socket, "connect"), { code: "ECONNREFUSED" });
    const raw = await rawFrame(port, socks);
    const candidate = pairLaunch(g);
    assert.equal((await once(candidate, "exit"))[0], 1);
    assert.equal(Number(readFileSync(g.ready, "utf8")), bridge.pid);
    assert.match(g.logText(), /stop the existing Screen Cast bridge/);
    assert.ok(!raw.destroyed);
    raw.destroy();
  } finally { for (const s of socks) s.destroy(); bridge.kill(); await exited; }
});

test("actual child WS pairs once, rejects wrong Origin/token, transfers exact v5 records, releases legacy caster", { timeout: 25000 }, async () => {
  const [port] = await freePorts(1);
  const g = goggles(); g.save(port, null);
  const bridge = pairLaunch(g), exited = once(bridge, "exit"), socks: ReturnType<typeof connect>[] = [];
  try {
    await g.until("startup", () => existsSync(g.ready));
    const denied = await wsConnect(socks);
    assert.match(await denied.upgrade("https://other.example"), /^HTTP\/1.1 403/);
    denied.socket.destroy();
    await g.until("wrong origin child reaped", () => g.logText().includes("exited with"));
    const wrong = await wsConnect(socks);
    assert.match(await wrong.upgrade(), /^HTTP\/1.1 101/);
    wrong.send(wsRecord("PAIR", Buffer.alloc(32, 0x11)));
    const refusal = await wrong.message();
    assert.equal(refusal.opcode, 8); assert.equal(refusal.data.readUInt16BE(), 1008);
    wrong.socket.destroy();
    await g.until("wrong token child reaped", () => (g.logText().match(/exited with/g) ?? []).length >= 2);
    const good = await wsConnect(socks);
    assert.match(await good.upgrade(wsOrigin, "fixture.local:47803"), /^HTTP\/1.1 101/);
    good.send(wsRecord("PAIR", pairSecret));
    assert.equal((await good.record("PAOK")).length, 0);
    good.send(hello(724, { format: "h264" }));
    const info = await good.record("INFO");
    assert.equal(info.readUInt32BE(0), 5); assert.equal(info.readUInt32BE(4), 724);
    assert.ok((await good.record("FRAM")).length > 12);
    good.send(wsRecord("PING", Buffer.alloc(8, 0xef)));
    assert.deepEqual((await good.record("PONG")).subarray(0, 8), Buffer.alloc(8, 0xef));
    good.send(wsRecord("QUIT"));
    assert.match((await good.record("DONE")).toString(), /PC quit/);
    good.socket.destroy();
    await g.until("paired child reaped", () => (g.logText().match(/exited with/g) ?? []).length >= 3);
    const replay = connect(wsPort, loop); socks.push(replay);
    await assert.rejects(once(replay, "connect"), { code: "ECONNREFUSED" });
    const raw = await rawFrame(port, socks); raw.destroy();
    assert.ok(!g.logText().includes(pairSecret.toString("hex")));
    assert.ok(!g.logText().includes(pairDigest));
  } finally { for (const s of socks) s.destroy(); bridge.kill(); await exited; }
});

test("raw TCP and paired WS share one caster; closing WS never releases the raw owner's slot", { timeout: 20000 }, async () => {
  const [port] = await freePorts(1);
  const g = goggles(); g.save(port, null);
  const bridge = pairLaunch(g), exited = once(bridge, "exit"), socks: ReturnType<typeof connect>[] = [];
  try {
    await g.until("startup", () => existsSync(g.ready));
    const raw = await rawFrame(port, socks);
    const ws = await wsConnect(socks);
    assert.match(await ws.upgrade(), /^HTTP\/1.1 101/);
    ws.send(wsRecord("PAIR", pairSecret)); await ws.record("PAOK");
    ws.send(hello(725, { format: "h264" }));
    await ws.record("INFO");
    assert.match((await ws.record("DONE")).toString(), /another PC is already casting/);
    ws.socket.destroy();
    await g.until("WS child reaped", () => g.logText().includes("exited with"));
    const second = connect(port, loop); socks.push(second); await once(second, "connect");
    const client = new FixtureSocket(second); second.write(hello(726, { format: "h264" }));
    const first = await client.take(8); assert.equal(first.toString("ascii", 4, 8), "INFO");
    await client.take(first.readUInt32BE() - 4);
    const done = await client.take(8); assert.equal(done.toString("ascii", 4, 8), "DONE");
    assert.match((await client.take(done.readUInt32BE() - 4)).toString(), /another PC is already casting/);
    raw.destroy(); second.destroy();
    await g.until("raw owner gone", () => (g.logText().match(/exited with/g) ?? []).length >= 3);
    const next = await rawFrame(port, socks); next.destroy();
  } finally { for (const s of socks) s.destroy(); bridge.kill(); await exited; }
});

test("the actual WS child relays an exact maximum record and terminates when the Network grant is lost", { timeout: 25000 }, async () => {
  const [port] = await freePorts(1);
  const g = goggles(); g.save(port, null);
  const bridge = pairLaunch(g, { TG_TEST_WS_MAX_AU: "1" }), exited = once(bridge, "exit"), socks: ReturnType<typeof connect>[] = [];
  try {
    await g.until("startup", () => existsSync(g.ready));
    const ws = await wsConnect(socks);
    assert.match(await ws.upgrade(), /^HTTP\/1.1 101/);
    ws.send(wsRecord("PAIR", pairSecret)); await ws.record("PAOK");
    ws.send(hello(727, { format: "h264" })); await ws.record("INFO");
    const frame = await ws.record("FRAM");
    assert.equal(frame.length + 8, 4194580);
    assert.deepEqual(frame.subarray(12, 20), Buffer.from([0, 0, 0, 1, 0x67, 1, 2, 3]));
    // Link grant loss, not an abrupt externally simulated peer crash. The supervisor must
    // terminate even if the client now stops reading in the middle of a large output record.
    writeFileSync(join(g.dir, "network/status"), "printf 'state=down\\npid=0\\nstart=0\\n'\n");
    await g.until("bridge stopped after link loss", () => bridge.exitCode !== null, 8000);
    assert.equal((await exited)[0], 0);
    assert.ok(!existsSync(g.ready));
    assert.equal(g.status(), "");
    assert.match(g.logText(), /network mod does not confirm the link/);
    for (const p of [port, wsPort]) {
      const probe = connect(p, loop); socks.push(probe);
      await assert.rejects(once(probe, "connect"), { code: "ECONNREFUSED" });
    }
  } finally {
    for (const s of socks) s.destroy();
    if (bridge.exitCode === null && bridge.signalCode === null) bridge.kill();
    await exited;
  }
});

test("unused 60-second pairing listener expires while the original raw TCP service stays ready", { timeout: 75000 }, async () => {
  const [port] = await freePorts(1);
  const g = goggles(); g.save(port, null);
  const bridge = pairLaunch(g), exited = once(bridge, "exit"), socks: ReturnType<typeof connect>[] = [];
  try {
    await g.until("startup", () => existsSync(g.ready));
    await pause(61500);
    const expired = connect(wsPort, loop); socks.push(expired);
    await assert.rejects(once(expired, "connect"), { code: "ECONNREFUSED" });
    assert.equal(Number(readFileSync(g.ready, "utf8")), bridge.pid);
    const raw = await rawFrame(port, socks); raw.destroy();
  } finally { for (const s of socks) s.destroy(); bridge.kill(); await exited; }
});

test("the actual WS child limits zero-length fragments and control-frame floods before a source can start", { timeout: 15000 }, async () => {
  const [port] = await freePorts(1);
  const g = goggles(); g.save(port, null);
  const bridge = pairLaunch(g), exited = once(bridge, "exit"), socks: ReturnType<typeof connect>[] = [];
  try {
    await g.until("startup", () => existsSync(g.ready));
    const fragmented = await wsConnect(socks);
    assert.match(await fragmented.upgrade(), /^HTTP\/1.1 101/);
    fragmented.send(Buffer.alloc(0), 2, true, false);
    for (let i = 0; i < 17; i++) fragmented.send(Buffer.alloc(0), 0, true, false);
    await assert.rejects(fragmented.message());
    fragmented.socket.destroy();
    await g.until("fragmenting child gone", () => g.logText().includes("exited with"));
    const flood = await wsConnect(socks);
    assert.match(await flood.upgrade(), /^HTTP\/1.1 101/);
    for (let i = 0; i < 65; i++) flood.send(Buffer.alloc(0), 10);
    await assert.rejects(flood.message());
    flood.socket.destroy();
    await g.until("flood child gone", () => (g.logText().match(/exited with/g) ?? []).length >= 2);
    assert.ok(!g.logText().includes("casting the liveview stream"));
    const good = await wsConnect(socks);
    assert.match(await good.upgrade(), /^HTTP\/1.1 101/);
    good.send(wsRecord("PAIR", pairSecret)); await good.record("PAOK");
    good.send(hello(728, { format: "h264" })); await good.record("INFO");
    assert.ok((await good.record("FRAM")).length > 12);
    good.socket.destroy();
  } finally { for (const s of socks) s.destroy(); bridge.kill(); await exited; }
});
