// Single-file ESM host module entry point for Screen Cast (`tinkerglass-host.mjs`).
// Exports `cli()` for `tg screencast ...` and `rpc` methods for the desktop web panel.
import { device } from "#tg/core/contract.ts";
import type { Pipe } from "#tg/core/link.ts";
import { discover, DISCOVERY_PORT } from "./discover.ts";
import { parseEndpoint, screencast } from "./screencast.ts";

export interface HostModuleContext {
  modId: string;
  version: string;
  cacheDir: string;
  serial?: string;
  log: (line: string) => void;
  getUsbDevices?: () => Promise<USBDevice[]>;
  openWindowsLinkPipe?: () => Promise<Pipe | null>;
}

const USAGE = [
  "tg screencast — watch the goggles' H.264 liveview or raw NV12 drone camera over USB or the network",
  "",
  "Usage:",
  "  tg screencast [--serial=S | --host=HOST[:PORT] | --discover [--discovery-port=PORT]]",
  "                [--source=liveview|drone] [--scale=1|2|4] [--fps=1..30]",
  "                [--out=FILE | --stdout | --tcp[=PORT]]",
  "  tg screencast --serve [--serial=S]   (requires ADB/control link helper)",
  "  tg screencast --stop [--serial=S]    (requires ADB/control link helper)",
].join("\n");

function parseFlags(argv: string[]) {
  const flags = new Map<string, string | true>();
  const pos: string[] = [];
  for (const arg of argv) {
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq > 0) flags.set(arg.slice(2, eq), arg.slice(eq + 1));
      else flags.set(arg.slice(2), true);
    } else {
      pos.push(arg);
    }
  }
  return { flags, pos };
}

export async function cli(argv: string[], ctx: HostModuleContext): Promise<number> {
  const { flags, pos } = parseFlags(argv);
  if (flags.has("help") || pos[0] === "help") {
    process.stdout.write(USAGE + "\n");
    return 0;
  }
  const flagStr = (k: string) => typeof flags.get(k) === "string" ? String(flags.get(k)) : undefined;
  const shows = (k: string) => flags.get(k) === true;
  if (flags.has("serve") || flags.has("stop")) {
    const serve = shows("serve"), stop = shows("stop");
    if (serve === stop) throw new Error(serve ? "use --serve or --stop, not both" : "--serve and --stop take no value");
    const which = serve ? "serve" : "stop";
    for (const k of flags.keys()) {
      if (!["serve", "stop", "adb", "serial", "json"].includes(k))
        throw new Error(`--${which} takes only --adb/--serial (got --${k})`);
    }
    if (pos.length) throw new Error(`unexpected screencast argument: ${pos[0]}`);
    throw new Error(`--${which} is handled via the goggles' menu/panel toggle in the standalone host module`);
  }
  for (const k of ["source", "scale", "fps", "out", "serial"]) {
    if (flags.has(k) && typeof flags.get(k) !== "string") throw new Error(`--${k} needs a value (--${k}=…)`);
  }
  const num = (k: string, ok: (n: number) => boolean, what: string) => {
    const v = flagStr(k);
    if (v === undefined) return undefined;
    const n = Number(v);
    if (!Number.isInteger(n) || !ok(n)) throw new Error(`--${k} must be ${what}`);
    return n;
  };
  const scale = num("scale", (n) => device.limits.screencap_scales.includes(n), device.limits.screencap_scales.join(", ")) as 1 | 2 | 4 | undefined;
  const fps = num("fps", (n) => n >= 1 && n <= device.limits.screencast_fps_max, `1..${device.limits.screencast_fps_max}`);
  const source = flagStr("source") ?? (scale !== undefined || fps !== undefined ? "drone" : "liveview");
  if (source !== "liveview" && source !== "drone") throw new Error("--source must be liveview or drone");
  if (source === "liveview" && (scale !== undefined || fps !== undefined))
    throw new Error("--source=liveview is H.264 at the size and rate the goggles encode it: no --scale or --fps");
  const format = source === "drone" ? "nv12" : "h264";
  const host = flagStr("host");
  const doDiscover = flags.has("discover");
  if (flags.has("host") && !host) throw new Error("--host needs HOST or HOST:PORT");
  if (host && doDiscover) throw new Error("use --host or --discover, not both");
  const discoveryPort = num("discovery-port", (n) => n >= 1 && n <= 65535, "a port (1..65535)");
  if (flags.has("discovery-port") && (discoveryPort === undefined || !doDiscover))
    throw new Error("--discovery-port=PORT goes with --discover");
  const networked = !!host || doDiscover;
  const serial = flagStr("serial") ?? ctx.serial;
  if (networked && flagStr("serial")) throw new Error("--serial selects a USB device; use it without --host or --discover");
  if (pos.length) throw new Error(`unexpected screencast argument: ${pos[0]}`);
  if (networked && format === "nv12" && scale !== undefined && scale !== 4)
    throw new Error("NV12 over the network needs --scale=4");
  const castScale = networked && format === "nv12" ? 4 : scale;
  const tcp = flags.get("tcp");
  const port = typeof tcp === "string" ? num("tcp", (n) => n >= 1 && n <= 65535, "a port (1..65535)") : undefined;
  const file = flagStr("out");
  const sink = tcp !== undefined ? "tcp" : file ? "file" : flags.has("stdout") ? "stdout" : "ffplay";
  const log = sink === "stdout" ? (s: string) => void process.stderr.write(`${s}\n`) : ctx.log;
  const why = await screencast({
    want: { format, scale: castScale, fps },
    sink, file, port, serial, host, discover: doDiscover, discoveryPort, log,
    getUsbDevices: ctx.getUsbDevices,
    openWindowsLinkPipe: ctx.openWindowsLinkPipe,
  });
  if (flags.has("json") && sink !== "stdout")
    process.stdout.write(JSON.stringify({ ok: true, ended: why }) + "\n");
  else log(`screen cast ended: ${why}`);
  return 0;
}

export const rpc = {
  async discover(params: unknown, ctx: HostModuleContext) {
    const port = params && typeof params === "object" && "port" in params && typeof (params as { port?: unknown }).port === "number"
      ? (params as { port: number }).port
      : DISCOVERY_PORT;
    const endpoint = await discover(ctx.log, port);
    return { endpoint };
  },
  async parseEndpoint(params: unknown) {
    if (!params || typeof params !== "object" || typeof (params as { host?: unknown }).host !== "string")
      throw new Error("parseEndpoint requires { host: string }");
    return parseEndpoint((params as { host: string }).host);
  },
};
