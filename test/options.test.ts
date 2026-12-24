import assert from "node:assert/strict";
import { test } from "node:test";
import { parseOptions } from "../host/options.ts";

const cast = (...argv: string[]) => { const job = parseOptions(argv); assert.equal(job.do, "cast"); return (job as Extract<typeof job, { do: "cast" }>).cast; };

test("without options: the liveview over USB in a window", () => {
  const c = cast();
  assert.deepEqual([c.want.format, c.sink, c.host, c.discover, c.serial], ["h264", "ffplay", undefined, undefined, undefined]);
});

test("a size or a rate asks for the drone's picture, which the network carries at a quarter", () => {
  assert.deepEqual(cast("--fps=10").want, { format: "nv12", scale: undefined, fps: 10 });
  assert.deepEqual(cast("--discover", "--source", "drone").want, { format: "nv12", scale: 4, fps: undefined });
  assert.throws(() => cast("--source=liveview", "--scale=2"), /no --scale or --fps/);
  assert.throws(() => cast("--host=h", "--scale=1"), /needs --scale=4/);
});

test("--tcp takes a port or its default", () => {
  assert.deepEqual([cast("--tcp").sink, cast("--tcp").port, cast("--tcp=9000").port], ["tcp", 7878, 9000]);
  for (const bad of ["--tcp=0", "--tcp=x", "--tcp="]) assert.throws(() => cast(bad), /--tcp must be a port/, bad);
});

test("options that contradict each other are refused", () => {
  for (const [argv, why] of [
    [["--serve", "--stop"], /--serve cannot be used with --stop/],
    [["--serve", "--discover"], /--serve cannot be used with --discover/],
    [["--stop", "--out=x"], /--stop cannot be used with --out/],
    [["--find", "--stdout"], /--find cannot be used with --stdout/],
    [["--host=h", "--discover"], /--host cannot be used with --discover/],
    [["--host=h", "--serial=s"], /--host cannot be used with --serial/],
    [["--out=x", "--stdout"], /--out cannot be used with --stdout/],
    [["--discovery-port=5"], /goes with --discover or --find/],
    [["--adb"], /goes with --serve or --stop/],
    [["--serve", "x"], /Unexpected argument 'x'/],
    [["--nope"], /Unknown option '--nope'/],
    [["--out="], /--out must not be empty/],
  ] as const) assert.throws(() => parseOptions([...argv]), why, argv.join(" "));
  assert.deepEqual(parseOptions(["--serve", "--serial=s"]), { do: "serve", serial: "s", adb: undefined });
  assert.deepEqual(parseOptions(["--stop", "--adb"]), { do: "stop", serial: undefined, adb: true });
  assert.deepEqual(parseOptions(["--find", "--discovery-port=5"]), { do: "find", discoveryPort: 5 });
});

test("the goggles tg run was given are used, unless the program names some or goes over the network", () => {
  const serial = (...argv: string[]) => { const job = parseOptions(argv, "env"); return job.do === "cast" ? job.cast.serial : (job as { serial?: string }).serial; };
  assert.deepEqual([serial(), serial("--serve"), serial("--stop"), serial("--serial=s"), serial("--discover"), serial("--host=h")],
    ["env", "env", "env", "s", undefined, undefined]);
});
