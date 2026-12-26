// Pointer gestures on the picture as buttons of the goggles: a swipe is the joystick pushed that
// way once, a click is OK. (A right click is Back: Panel.svelte.)
import type { Key } from "./wire.ts";

/** A pointer that moved less than this is a click, in CSS pixels. */
const CLICK_PX = 10;
/** A swipe is at least this long. */
const SWIPE_PX = 30;
/** ... and this many times longer one way than the other: a diagonal could mean either. */
const STRAIGHT = 1.5;

/** The button for a pointer that went down and came up (dx, dy) away; null when it is not clear which. */
export function gestureKey(dx: number, dy: number): Key | null {
  const x = Math.abs(dx), y = Math.abs(dy);
  if (Math.hypot(dx, dy) < CLICK_PX) return "OK";
  if (Math.max(x, y) < SWIPE_PX || Math.max(x, y) < STRAIGHT * Math.min(x, y)) return null;
  if (x > y) return dx > 0 ? "RIGHT" : "LEFT";
  return dy > 0 ? "DOWN" : "UP";
}
