// `tg run screencast`: what mod.json's `host` runs on the PC. stdout has only what was asked for; everything else goes to stderr.
import type { Device } from "#tg/core/device.ts";
import { LinkGoggles } from "#tg/core/goggles.ts";
import { connectDevice } from "#tg/cli/adb.ts";
import { connectCliUsb } from "#tg/cli/usblink.ts";
import { discover, DISCOVERY_PORT } from "./discover.ts";
import { parseOptions, USAGE } from "./options.ts";
import { screencast } from "./screencast.ts";
import { serveNetwork, stopServing } from "./serve.ts";

const log = (s: string) => void process.stderr.write(`${s}\n`);

/** The goggles over USB, or over ADB when they are not in the tinkerglass USB mode, `serial` names one or `adb` asks for it. */
async function withDevice<T>({ serial, adb }: { serial?: string; adb?: boolean }, run: (dev: Device) => Promise<T>): Promise<T> {
  const link = serial === undefined && !adb ? await connectCliUsb("tg screencast") : null;
  if (!link) return run(await connectDevice(serial));
  try { return await run(new LinkGoggles(link, "usb").device()); } finally { await link.close().catch(() => {}); }
}

async function main(argv: string[]): Promise<void> {
  const job = parseOptions(argv, process.env.ANDROID_SERIAL || undefined);
  switch (job.do) {
    case "help": process.stdout.write(USAGE); return;
    case "find": {
      const e = await discover(log, job.discoveryPort ?? DISCOVERY_PORT);
      if (!e) throw new Error("no Screen Cast bridge answered on the network");
      process.stdout.write(`${e.host}:${e.port}\n`);
      return;
    }
    case "serve": log(await withDevice(job, (dev) => serveNetwork(dev, log))); return;
    case "stop": log(await withDevice(job, stopServing) ? "stopped the Screen Cast bridge" : "no Screen Cast bridge was running"); return;
    case "cast": log(`screen cast ended: ${await screencast({ ...job.cast, log })}`);
  }
}

const code = await main(process.argv.slice(2)).then(() => 0, (e: Error) => { log(e.message); return 1; });
// USB and sockets may keep the process: end it once stdout is out
process.stdout.write("", () => process.exit(code));
setTimeout(() => process.exit(code), 2000).unref();   // a reader that stopped does not hold it
