<script lang="ts">
  // Screen Cast panel: the goggles' liveview or the drone's camera on this page, over a link
  // stream. The bridge is started through the control link, then the panel opens its stream.
  import { onDestroy, onMount, tick as rendered } from "svelte";
  import type { PanelClient } from "#tg/panel";
  import Listeners from "./Listeners.svelte";
  import { startCast, type Cast } from "./panel-cast.ts";
  import type { AccessUnit } from "./h264.ts";
  import CastHealth from "./CastHealth.svelte";
  import { Health, type Snapshot } from "./health.ts";
  import { canDecodeH264, H264_UNSUPPORTED, H264Player } from "./player.ts";
  import { nv12Size, nv12ToRgba } from "./nv12.ts";
  import { gestureKey, keyboardKey } from "./gesture.ts";
  import { portError } from "./settings.ts";
  import { PIXFMT, type Format, type Info, type Key } from "./wire.ts";

  let { client }: { client: PanelClient } = $props();
  const FORMAT_KEY = "tinkerglass.screencast.format";
  const FORMATS: Format[] = ["h264", "nv12"];
  const h264Ok = canDecodeH264();
  // storage a browser policy blocks throws on access: the panel then starts with the default format
  const saved = (() => { try { return localStorage.getItem(FORMAT_KEY) as Format | null; } catch { return null; } })();

  let scale = $state<1 | 2 | 4>(2);
  let fps = $state(30);
  let format = $state<Format>(saved && FORMATS.includes(saved) ? saved : "h264");
  let cast = $state<Cast | null>(null);
  let info = $state<Info | null>(null);
  let starting = $state(false);
  let note = $state("");
  let discovering = $state(false);
  let foundEndpoint = $state("");
  // off again for every cast: a stray click must not press a button of goggles in flight
  let control = $state(false);
  let keyNote = $state("");
  let canvas: HTMLCanvasElement | undefined = $state();
  const health = new Health(true);
  let snap = $state<Snapshot | null>(null);
  let tick: ReturnType<typeof setInterval> | undefined;

  let destroyed = false;
  let pending: AbortController | null = null;
  let decoding = false;
  let player: H264Player | null = null;

  const newPlayer = () => new H264Player(canvas!, (why) => { note = why; }, {
    shown: (ptsUs) => health.shown(ptsUs),
    skipped: () => health.skipped(),
  });

  function refresh() {
    if (player) health.decodeQueue(player.queue);
    snap = health.snapshot();
  }
  onMount(() => { tick = setInterval(() => { if (snap) refresh(); }, 250); });

  function frame(data: Uint8Array, i: Info, ptsUs: number, au: AccessUnit | null) {
    if (i.pixfmt !== PIXFMT.H264 || !au) { void draw(data, i, ptsUs); return; }
    void player?.push(data, ptsUs, au);
  }

  async function draw(data: Uint8Array, i: Info, ptsUs: number) {
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    if (decoding) { health.skipped(); return; }          // a frame that comes while one decodes is dropped
    decoding = true;
    try {
      if (canvas.width !== i.w || canvas.height !== i.h) { canvas.width = i.w; canvas.height = i.h; }
      if (data.length !== nv12Size(i.w, i.h)) return;
      const img = new ImageData(i.w, i.h);
      nv12ToRgba(data, i.w, i.h, img.data);
      ctx.putImageData(img, 0, 0);
      health.shown(ptsUs);
    } catch (e) {
      note = `cannot show a frame: ${(e as Error).message}`;
    } finally {
      decoding = false;
    }
  }

  const controllable = $derived(!!cast && info?.pixfmt === PIXFMT.H264);
  const controlling = $derived(controllable && control);
  let down: { id: number; x: number; y: number } | null = null;

  function press(key: Key) {
    keyNote = `Sent ${key}`;
    cast?.press(key);
  }
  function pointerDown(e: PointerEvent) {
    // a second finger or button makes it no gesture of ours
    if (!controlling || !e.isPrimary || e.button !== 0) { down = null; return; }
    down = { id: e.pointerId, x: e.clientX, y: e.clientY };
    canvas?.setPointerCapture(e.pointerId);      // a swipe may end outside the picture
  }
  function pointerUp(e: PointerEvent) {
    const from = down;
    if (from?.id !== e.pointerId) return;
    down = null;
    if (!controlling) return;
    const key = gestureKey(e.clientX - from.x, e.clientY - from.y);
    if (key) press(key);
  }
  function contextMenu(e: MouseEvent) {
    if (!controlling) return;
    e.preventDefault();
    down = null;                                 // a long touch: its end is no click
    press("BACK");
  }
  /** the mouse's own Back button: the browser goes back a page when it comes up, unless that is prevented */
  function mouseUp(e: MouseEvent) {
    if (!controlling || e.button !== 3) return;
    e.preventDefault();
    press("BACK");
  }
  function keyDown(e: KeyboardEvent) {
    const key = controlling ? keyboardKey(e) : null;
    if (!key) return;
    e.preventDefault();                          // no scrolling
    if (!e.repeat) press(key);                   // a held key repeats faster than the goggles take presses
  }
  /** The keys go to the picture at once: a click there to focus it would press OK. */
  async function controlChanged() {
    await rendered();
    if (controlling) canvas?.focus({ preventScroll: true });
  }

  async function start() {
    note = "";
    control = false;
    keyNote = "";
    if (format === "h264" && !h264Ok) { note = H264_UNSUPPORTED; return; }
    starting = true;
    health.reset();
    refresh();
    pending = new AbortController();
    try {
      if (format === "h264" && canvas) player = newPlayer();
      const started = await startCast({
        client, health,
        want: format === "h264" ? { format } : { format, scale, fps },
        onFrame: frame,
        onKeyError: (why) => { keyNote = why; },
        onLog: (l) => console.info(`screencast: ${l}`),
        signal: pending.signal,
      });
      if (destroyed) { await started.stop("page left"); return; }      // the panel went away while starting
      cast = started;
      info = cast.info;
      cast.ended.then((why) => { note = `ended: ${why}`; cast = null; info = null; player?.close(); player = null; refresh(); });
    } catch (e) {
      player?.close();
      player = null;
      note = e instanceof Error ? e.message : String(e);
      refresh();
    } finally {
      starting = false;
      pending = null;
    }
  }
  const stop = () => cast?.stop("stopped");
  async function discoverOnWifi() {
    if (!client.launchHost || discovering) return;
    discovering = true;
    foundEndpoint = "";
    try {
      const { discovery_port: port } = await client.getConfig();
      const program = await client.launchHost(["--find", ...(port && !portError(port) ? [`--discovery-port=${port}`] : [])]);
      const [found, log] = await Promise.all([program.stdout, program.stderr].map((s) => new Response(s).text()));
      foundEndpoint = found.trim() || log.trim().split("\n").at(-1)!;
    } catch (e) {
      foundEndpoint = e instanceof Error ? e.message : String(e);
    } finally {
      discovering = false;
    }
  }
  const pick = (f: Format) => { format = f; try { localStorage.setItem(FORMAT_KEY, f); } catch { /* not kept */ } };
  onDestroy(() => { destroyed = true; clearInterval(tick); pending?.abort(); void cast?.stop("page left"); player?.close(); });
</script>

<div class="stack tight">
  <p class="small muted">
    {#if format === "h264"}The goggles' own H.264 liveview: the drone's video with the OSD, as the phone app gets it.{:else}The drone's own camera picture, without OSD or menus, as raw frames (USB 2.0 carries 720×540 at about 28 fps or the full 1440×1080 at about 10).{/if}
  </p>
  {#if !cast}
    <div class="row small">
      {#if format !== "h264"}
      <label>Size
        <select bind:value={scale} disabled={starting}>
          <option value={1}>1440×1080 (full)</option>
          <option value={2}>720×540</option>
          <option value={4}>360×270</option>
        </select>
      </label>
      <label>fps
        <select bind:value={fps} disabled={starting}>
          {#each [5, 10, 15, 20, 30] as f (f)}<option value={f}>{f}</option>{/each}
        </select>
      </label>
      {/if}
      <label>Format
        <select value={format} onchange={(e) => pick(e.currentTarget.value as Format)} disabled={starting}>
          <option value="h264">H.264 liveview (drone video + OSD)</option>
          <option value="nv12">Drone camera (no OSD, raw)</option>
        </select>
      </label>
    </div>
    <div><button class="primary" onclick={start} disabled={starting}>{starting ? "Starting…" : "Start"}</button></div>
    <p class="small muted">If the goggles are in DJI USB mode, use “Switch for PC apps” above before starting.</p>
  {:else}
    <div class="row">
      <button onclick={stop}>Stop</button>
      {#if info && info.pixfmt !== PIXFMT.H264}<span class="small mono">{info.fps} fps asked</span>{/if}
    </div>
  {/if}
  {#if format === "h264"}
    <p class="small muted">
      The encoder is DJI's (H.264 High, 20 Mbit/s cap, a key frame every 30 frames) and runs for the phone app whether or not anyone
      watches. Nothing outside the media service can change its bitrate, key-frame interval or size, so this panel has no controls for them.
    </p>
  {/if}
  {#if snap}<CastHealth {snap} />{/if}
  <canvas bind:this={canvas} class:hidden={!cast} class:controlling aria-label="The goggles' video"
    onpointerdown={pointerDown} onpointerup={pointerUp} onpointercancel={() => { down = null; }} oncontextmenu={contextMenu}
    onmouseup={mouseUp} onkeydown={keyDown} tabindex={controlling ? 0 : undefined}></canvas>
  {#if controllable}
    <label class="small"><input type="checkbox" bind:checked={control} onchange={controlChanged} /> Control the goggles (experimental)</label>
    {#if control}
      <p class="small muted">
        On the picture: swipe up, down, left or right to push the joystick that way, click for OK, right-click or the mouse's Back button for Back.
        With the picture focused: arrow keys, Enter for OK, Backspace for Back.
        These are real button presses, also in flight.
      </p>
      <div class="small mono" role="status">{keyNote}</div>
    {/if}
  {/if}
  {#if format === "h264" && !h264Ok && !cast}<div class="small muted">{H264_UNSUPPORTED}</div>{/if}
  {#if note}<div class="small muted" role="status">{note}</div>{/if}
  {#if client.launchHost}
    <div class="row small">
      <button onclick={discoverOnWifi} disabled={discovering}>{discovering ? "Searching…" : "Discover on Wi-Fi"}</button>
      {#if foundEndpoint}<span class="muted mono">{foundEndpoint}</span>{/if}
    </div>
  {/if}
</div>
<Listeners {client} />

<style>
  .tight { gap: 8px; }
  label { display: inline-flex; gap: 6px; align-items: center; }
  .hidden { display: none; }
  canvas { max-width: 100%; height: auto; border: 1px solid var(--line, #333); border-radius: 6px; background: #000; }
  /* a swipe on a touch screen must not scroll the page */
  canvas.controlling { cursor: pointer; touch-action: none; user-select: none; }
</style>
