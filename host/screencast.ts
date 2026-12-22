// Screen Cast host session (moved out of tinkerglass core CLI into this mod's host module).
import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { Writable } from "node:stream";
import { finished } from "node:stream/promises";
import { device } from "#tg/core/contract.ts";
import { connectLink, ControlLink, Role, type Pipe } from "#tg/core/link.ts";
import { discover, DISCOVERY_PORT, type Endpoint } from "./discover.ts";
import { startCast, type Cast } from "../web/cast.ts";
import { Health, healthLine } from "../web/health.ts";
import { DEFAULTS } from "../web/settings.ts";
import { PIXFMT, type Info, type Want } from "../web/wire.ts";

export interface ScreencastOpts {
  want: Want;
  sink: "ffplay" | "stdout" | "file" | "tcp";
  file?: string;
  port?: number;
  serial?: string;
  host?: string;
  discover?: boolean;
  discoveryPort?: number;
  log: (s: string) => void;
  getUsbDevices?: () => Promise<USBDevice[]>;
  openWindowsLinkPipe?: () => Promise<Pipe | null>;
}

const CONNECT_MS = 5000;
const QUEUE_HIGH = 4 << 20;
const BACKLOG_BYTES = 8 << 20;
const CLIENT_BACKLOG_BYTES = 8 << 20;
const HEALTH_EVERY_MS = 5000;

export function parseEndpoint(s: string): Endpoint {
  const m = /^([^:\s]+)(?::(\d+))?$/.exec(s);
  const port = m?.[2] === undefined ? DEFAULTS.port : Number(m[2]);
  if (!m || port < 1 || port > 65535) throw new Error(`--host must be HOST or HOST:PORT (port 1..65535), not "${s}"`);
  return { host: m[1], port };
}

export function socketPipe(sock: Socket): Pipe {
  const queue: Uint8Array[] = [];
  let queued = 0;
  let lost: Error | null = null;
  let pending: { ok: (b: Uint8Array) => void; fail: (e: Error) => void } | null = null;
  const lose = (e: Error) => {
    lost ??= e;
    const p = pending;
    pending = null;
    p?.fail(lost);
  };
  sock.on("data", (chunk: Buffer) => {
    const bytes = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.length);
    if (pending) {
      const p = pending;
      pending = null;
      p.ok(bytes);
      return;
    }
    queue.push(bytes);
    queued += bytes.length;
    if (queued > QUEUE_HIGH) sock.pause();
  });
  sock.on("error", lose);
  sock.on("end", () => lose(new Error("the bridge closed the connection")));
  sock.on("close", () => lose(new Error("connection closed")));
  return {
    async send(data) {
      if (lost || sock.destroyed) throw lost ?? new Error("connection closed");
      if (sock.write(data)) return;
      await new Promise<void>((ok, fail) => {
        const done = () => {
          sock.off("drain", done);
          sock.off("close", done);
          if (lost) fail(lost);
          else ok();
        };
        sock.once("drain", done);
        sock.once("close", done);
      });
    },
    recv() {
      const next = queue.shift();
      if (next) {
        queued -= next.length;
        if (queued <= QUEUE_HIGH / 2 && sock.isPaused()) sock.resume();
        return Promise.resolve(next);
      }
      if (lost) return Promise.reject(lost);
      return new Promise<Uint8Array>((ok, fail) => { pending = { ok, fail }; });
    },
    async close() {
      if (sock.destroyed) return;
      await new Promise<void>((ok) => {
        const t = setTimeout(() => { sock.destroy(); ok(); }, 500);
        sock.end(() => { clearTimeout(t); sock.destroy(); ok(); });
      });
    },
  };
}

function connectBridge(e: Endpoint): Promise<Socket> {
  return new Promise<Socket>((ok, fail) => {
    const sock = connect({ host: e.host, port: e.port });
    const t = setTimeout(() => { sock.destroy(); fail(new Error(`${e.host}:${e.port}: no answer within ${CONNECT_MS / 1000} s`)); }, CONNECT_MS);
    sock.once("error", (err) => { clearTimeout(t); fail(new Error(`${e.host}:${e.port}: ${err.message}`)); });
    sock.once("connect", () => {
      clearTimeout(t);
      sock.removeAllListeners("error");
      sock.setNoDelay(true);
      sock.setKeepAlive(true, 5000);
      ok(sock);
    });
  });
}

async function openBridge(o: ScreencastOpts): Promise<Pipe> {
  const udp = o.discoveryPort ?? DISCOVERY_PORT;
  const e = o.host ? parseEndpoint(o.host) : await discover(o.log, udp);
  if (!e) throw new Error(`no Screen Cast bridge answered discovery on UDP ${udp} (switch More → tinkerglass → Mods → Network on, switch Screen Cast on, and join the same network; a discovery_port other than ${DISCOVERY_PORT} needs --discovery-port)`);
  o.log(`connecting to ${e.host}:${e.port}`);
  return socketPipe(await connectBridge(e));
}

export interface Sink { stream: Writable; close: () => Promise<void> }

const FLUSH_MS = 2000;
const bounded = (p: Promise<unknown>) =>
  Promise.race([p.then(() => true, () => true), new Promise<boolean>((ok) => setTimeout(() => ok(false), FLUSH_MS).unref())]);
const UNWRITTEN = `not written out within ${FLUSH_MS / 1000} s, the output is incomplete`;

function input(info: Info): string[] {
  if (info.pixfmt === PIXFMT.NV12) return ["-f", "rawvideo", "-pixel_format", "nv12", "-video_size", `${info.w}x${info.h}`, "-framerate", String(info.fps)];
  return ["-f", "h264", "-framerate", String(info.fps)];
}

function tcpSink(port: number, info: Info, log: (s: string) => void, fail: (why: string) => void): Sink {
  const clients = new Set<Socket>();
  const server = createServer((s) => {
    s.setNoDelay(true);
    clients.add(s);
    s.on("error", () => clients.delete(s));
    s.on("close", () => clients.delete(s));
  });
  server.on("error", (e) => fail(`TCP port ${port}: ${e.message}`));
  server.listen(port, "127.0.0.1", () => log(`listening on 127.0.0.1:${port}; watch with: ffplay ${input(info).join(" ")} tcp://127.0.0.1:${port}`));
  const stream = new Writable({
    write(chunk: Uint8Array, _enc: string, done: () => void) {
      for (const s of clients) {
        if (s.writableLength > CLIENT_BACKLOG_BYTES) { log("dropping a slow TCP client"); s.destroy(); clients.delete(s); }
        else s.write(chunk);
      }
      done();
    },
  });
  return {
    stream,
    close: async () => {
      server.close();
      await bounded(Promise.all([...clients].map((s) => new Promise<void>((ok) => s.end(ok)))));
      for (const s of clients) s.destroy();
    },
  };
}

export function makeSink(o: ScreencastOpts, info: Info, fail: (why: string) => void, stopped: (why: string) => void): Sink {
  switch (o.sink) {
    case "stdout":
      process.stdout.on("error", (e) => fail(`stdout: ${e.message}`));
      return {
        stream: process.stdout,
        close: async () => { if (!await bounded(new Promise<void>((ok) => process.stdout.write("", () => ok())))) fail(`stdout: ${UNWRITTEN}`); },
      };
    case "file": {
      const ws = createWriteStream(o.file!);
      ws.on("error", (e) => fail(`${o.file}: ${e.message}`));
      o.log(`writing to ${o.file}; play it with: ffplay ${input(info).join(" ")} ${o.file}`);
      return { stream: ws, close: async () => { ws.end(); if (!await bounded(finished(ws))) fail(`${o.file}: ${UNWRITTEN}`); } };
    }
    case "tcp":
      return tcpSink(o.port ?? 7878, info, o.log, fail);
    case "ffplay": {
      const live = info.pixfmt === PIXFMT.H264 ? ["-fflags", "nobuffer", "-flags", "low_delay", "-probesize", "32768"] : [];
      const child = spawn("ffplay", ["-loglevel", "warning", "-autoexit", ...live, ...input(info), "-i", "-", "-window_title", `goggles ${info.w}x${info.h}`],
        { stdio: ["pipe", "inherit", "inherit"], detached: true });
      let closing = false, killed = false;
      const exited = new Promise<void>((gone) => {
        child.on("error", (e) => { fail(`ffplay: ${e.message} (install ffmpeg, or use --out)`); gone(); });
        child.on("exit", (code, signal) => {
          if (code === 0 && !closing) stopped("ffplay closed");
          else if (code !== 0 && !killed) fail(`ffplay ${code === null ? `killed by ${signal}` : `exited with ${code}`}`);
          gone();
        });
      });
      child.stdin.on("error", () => {});
      return {
        stream: child.stdin,
        close: async () => {
          closing = true;
          child.stdin.end();
          await bounded(exited);
          if (child.exitCode === null && child.signalCode === null) { killed = true; child.kill("SIGTERM"); await bounded(exited); }
        },
      };
    }
  }
}

export function pickGoggles(devs: USBDevice[], serial?: string): USBDevice {
  const dji = devs.filter((d) => d.vendorId === device.usb.vid);
  if (serial !== undefined) {
    const d = dji.find((x) => x.serialNumber === serial);
    if (!d) throw new Error(`no goggles with serial ${serial} on USB`);
    return d;
  }
  const d = dji.find((x) => /goggle/i.test(x.productName ?? "")) ?? dji[0];
  if (!d) throw new Error("no goggles on USB");
  return d;
}

async function goggles(serial?: string, getUsbDevices?: () => Promise<USBDevice[]>): Promise<USBDevice> {
  if (getUsbDevices) return pickGoggles(await getUsbDevices(), serial);
  let mod: { WebUSB: new (o: { allowAllDevices: boolean }) => USB };
  try { mod = await import("usb"); }
  catch { throw new Error("the 'usb' package is missing (pnpm install; on Linux it needs libusb)"); }
  return pickGoggles(await new mod.WebUSB({ allowAllDevices: true }).getDevices(), serial);
}

export async function screencast(o: ScreencastOpts): Promise<string> {
  const networked = !!o.host || !!o.discover;
  let link: ControlLink | undefined;
  let usb: USBDevice | undefined;
  if (!networked) {
    if (process.platform === "win32" && o.openWindowsLinkPipe && !o.serial) {
      const wp = await o.openWindowsLinkPipe().catch(() => null);
      if (wp) {
        const winLink = new ControlLink(wp);
        try {
          await winLink.hello(Role.CLI, "tg screencast");
          link = winLink;
        } catch {
          await wp.close().catch(() => {});
        }
      }
    }
    if (!link) {
      usb = await goggles(o.serial, o.getUsbDevices);
      link = await connectLink(usb, Role.CLI, "tg screencast", { order: "last-first" }).catch(async (e) => { await usb?.close().catch(() => {}); throw e; });
    }
  }
  const pipe = networked ? await openBridge(o) : undefined;
  const health = new Health(false);
  const out: { sink?: Sink } = {};
  let cast: Cast | undefined;
  let failure = "";
  const fail = (why: string) => { failure ||= why; void cast?.stop(failure); };
  const stopped = (why: string) => void cast?.stop(why);
  let dropping = false;
  try {
    cast = await startCast({
      link, pipe, want: o.want, onLog: o.log, health,
      onFrame: (data, info, _pts, au) => {
        const s = (out.sink ??= makeSink(o, info, fail, stopped)).stream;
        if (dropping && s.writableLength <= BACKLOG_BYTES / 2 && (!au || au.key)) dropping = false;
        if (!dropping && s.writableLength > BACKLOG_BYTES) { dropping = true; o.log("the sink is too slow: dropping frames"); }
        if (!dropping) s.write(data);
      },
    });
  } catch (e) {
    await link?.close().catch(() => {});
    await usb?.close().catch(() => {});
    await pipe?.close().catch(() => {});
    throw e;
  }
  const running = cast;
  if (failure) void running.stop(failure);
  const { info } = running;
  o.log(info.pixfmt === PIXFMT.NV12 ? `casting the drone's picture, NV12 ${info.w}x${info.h} at up to ${info.fps} fps`
    : `casting the liveview stream, H.264 ${info.w}x${info.h}`);
  const report = o.sink === "stdout" ? undefined : setInterval(() => o.log(healthLine(health.snapshot())), HEALTH_EVERY_MS);
  const interrupt = () => void running.stop("stopped here");
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  const why = await running.ended;
  clearInterval(report);
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", interrupt);
  await out.sink?.close();
  await link?.close().catch(() => {});
  await usb?.close().catch(() => {});
  if (running.failed()) failure ||= why;
  if (failure) throw new Error(failure);
  return why;
}
