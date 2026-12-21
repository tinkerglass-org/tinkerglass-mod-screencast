import assert from "node:assert/strict";
import { test } from "node:test";
import type { Device } from "#tg/core/device.ts";
import { serveNetwork, stopServing } from "../host/serve.ts";
import { cli } from "../host/index.ts";

function fake(opts: { log: { id: string; text: string }; locked?: boolean; after: (line: string, state: { log: { id: string; text: string }; locked: boolean }) => void }) {
  const state = { log: opts.log, locked: opts.locked ?? false };
  const requests: string[] = [];
  const dev: Device = {
    label: "fake",
    async sh(cmd) {
      if (cmd.startsWith("printf")) {
        const line = /printf '%s\\n' '(.*)' > /.exec(cmd)![1];
        requests.push(line);
        opts.after(line, state);
        return { out: "", code: 0 };
      }
      if (cmd.includes("/menu/launch-host-")) return { out: "", code: 1 };
      if (cmd.includes("/bridge.lock") && cmd.includes("/proc/locks")) return { out: "", code: state.locked ? 0 : 1 };
      if (cmd.startsWith("set -- $(ls -i")) return { out: `${state.log.id}\n${state.log.text}`, code: 0 };
      throw new Error(`unexpected command: ${cmd}`);
    },
    async push() {},
    async pull() { return new Uint8Array(); },
  };
  return { dev, requests };
}

const old = { id: "10", text: "5 not serving: stale\n" };

test("--serve asks for the network and reports where the new bridge listens, ignoring the old log", async () => {
  const { dev, requests } = fake({ log: old, after: (_l, s) => { s.log = { id: "11", text: "1 mode network (asked)\n2 listening on 192.168.4.1 TCP 47800\n" }; } });
  assert.match(await serveNetwork(dev, () => {}, 2000), /192\.168\.4\.1:47800/);
  assert.deepEqual(requests, ["screencast --network"]);
});

test("--serve throws the bridge's reason when the network has no link", async () => {
  const { dev } = fake({ log: old, after: (_l, s) => { s.log = { id: "12", text: "1 not serving: the network mod has no link to give (switch Network on)\n" }; } });
  await assert.rejects(serveNetwork(dev, () => {}, 2000), /the network mod has no link to give/);
});

test("--stop waits for the bridge's lock to go, and says so when none held it", async () => {
  const running = fake({ log: old, locked: true, after: (l, s) => { if (l === "screencast --stop") setTimeout(() => { s.locked = false; }, 300); } });
  assert.equal(await stopServing(running.dev, 3000), true);
  assert.deepEqual(running.requests, ["screencast --stop"]);
  const none = fake({ log: old, after: () => {} });
  assert.equal(await stopServing(none.dev, 3000), false);
});

test("cli --serve and --stop validate flags", async () => {
  const ctx = { modId: "screencast", version: "0.5.0", cacheDir: "/tmp", log() {} };
  await assert.rejects(cli(["--serve", "--stop"], ctx), /not both/);
  await assert.rejects(cli(["--serve", "--discover"], ctx), /--serve takes only --adb\/--serial \(got --discover\)/);
  await assert.rejects(cli(["--stop", "--out=x"], ctx), /--stop takes only --adb\/--serial/);
  await assert.rejects(cli(["--serve=yes"], ctx), /takes no value/);
  await assert.rejects(cli(["--serve", "x"], ctx), /unexpected screencast argument: x/);
});
