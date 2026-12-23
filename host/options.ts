// The command line of `tg run screencast`.
import { parseArgs } from "node:util";
import { device } from "#tg/core/contract.ts";
import type { ScreencastOpts } from "./screencast.ts";

const { screencap_scales: SCALES, screencast_fps_max: FPS_MAX } = device.limits;
const TCP_PORT = 7878;

export const USAGE = `tg run screencast: the drone's video on this computer, over USB or the network

  tg run screencast [--serial=S] [picture] [output]                          over USB
  tg run screencast --host=HOST[:PORT] [picture] [output]                    from a bridge on the network
  tg run screencast --discover [--discovery-port=PORT] [picture] [output]    from the bridge that is found there

picture:  --source=liveview     the drone's video with the OSD, H.264 (default)
          --source=drone        the camera picture alone, raw NV12; --scale=${SCALES.join("|")} and --fps=1..${FPS_MAX} imply it
output:   an ffplay window (default), --out=FILE, --stdout, or --tcp[=PORT] (127.0.0.1, ${TCP_PORT})

  tg run screencast --find [--discovery-port=PORT]   print HOST:PORT of the bridge on the network
  tg run screencast --serve [--adb] [--serial=S]     start the bridge on the Network mod's link
  tg run screencast --stop [--adb] [--serial=S]      stop the running bridge
`;

export type Job =
  | { do: "help" }
  | { do: "find"; discoveryPort?: number }
  | { do: "serve" | "stop"; serial?: string; adb?: boolean }
  | { do: "cast"; cast: Omit<ScreencastOpts, "log"> };

/** `named`: the goggles `tg run --serial` was given (ANDROID_SERIAL), for what goes over USB or ADB. */
export function parseOptions(argv: string[], named?: string): Job {
  const { values: v } = parseArgs({
    args: argv.map((a) => a === "--tcp" ? `--tcp=${TCP_PORT}` : a),     // its port is optional
    options: {
      help: { type: "boolean", short: "h" }, find: { type: "boolean" }, serve: { type: "boolean" }, stop: { type: "boolean" },
      serial: { type: "string" }, adb: { type: "boolean" }, host: { type: "string" }, discover: { type: "boolean" }, "discovery-port": { type: "string" },
      source: { type: "string" }, scale: { type: "string" }, fps: { type: "string" },
      out: { type: "string" }, stdout: { type: "boolean" }, tcp: { type: "string" },
    },
  });
  const given = Object.keys(v) as (keyof typeof v)[];
  const only = (name: keyof typeof v, ...others: (keyof typeof v)[]) => {
    const odd = given.find((k) => k !== name && !others.includes(k));
    if (odd) throw new Error(`--${name} cannot be used with --${odd}`);
  };
  const oneOf = (...names: (keyof typeof v)[]) => {
    const [a, b] = names.filter((k) => given.includes(k));
    if (b) throw new Error(`--${a} cannot be used with --${b}`);
  };
  const number = (name: "discovery-port" | "scale" | "fps" | "tcp", ok: (n: number) => boolean, what: string) => {
    if (v[name] === undefined) return undefined;
    const n = Number(v[name]);
    if (!v[name].trim() || !Number.isInteger(n) || !ok(n)) throw new Error(`--${name} must be ${what}`);
    return n;
  };
  const isPort = (n: number) => n >= 1 && n <= 65535, PORT = "a port (1..65535)";
  for (const k of ["serial", "host", "out"] as const) if (v[k] === "") throw new Error(`--${k} must not be empty`);

  if (v.help) return { do: "help" };
  const discoveryPort = number("discovery-port", isPort, PORT);
  if (v.find) { only("find", "discovery-port"); return { do: "find", discoveryPort }; }
  if (v.serve) { only("serve", "serial", "adb"); return { do: "serve", serial: v.serial ?? named, adb: v.adb }; }
  if (v.stop) { only("stop", "serial", "adb"); return { do: "stop", serial: v.serial ?? named, adb: v.adb }; }

  if (v.adb) throw new Error("--adb goes with --serve or --stop");
  oneOf("host", "discover", "serial");
  oneOf("out", "stdout", "tcp");
  if (discoveryPort !== undefined && !v.discover) throw new Error("--discovery-port goes with --discover or --find");
  const scale = number("scale", (n) => SCALES.includes(n), SCALES.join(", ")) as 1 | 2 | 4 | undefined;
  const fps = number("fps", (n) => n >= 1 && n <= FPS_MAX, `1..${FPS_MAX}`);
  const drone = scale !== undefined || fps !== undefined;
  const source = v.source ?? (drone ? "drone" : "liveview");
  if (source !== "liveview" && source !== "drone") throw new Error("--source must be liveview or drone");
  if (source === "liveview" && drone) throw new Error("--source=liveview is H.264 at the size and rate the goggles encode it: no --scale or --fps");
  const networked = !!v.host || !!v.discover, nv12 = source === "drone";
  if (networked && nv12 && scale !== undefined && scale !== 4) throw new Error("NV12 over the network needs --scale=4");
  return {
    do: "cast",
    cast: {
      want: { format: nv12 ? "nv12" : "h264", scale: networked && nv12 ? 4 : scale, fps },
      sink: v.tcp !== undefined ? "tcp" : v.out ? "file" : v.stdout ? "stdout" : "ffplay",
      file: v.out, port: number("tcp", isPort, PORT), serial: v.serial ?? (networked ? undefined : named), host: v.host, discover: v.discover, discoveryPort,
    },
  };
}
