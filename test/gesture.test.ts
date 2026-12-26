import assert from "node:assert/strict";
import { test } from "node:test";
import { gestureKey } from "../web/gesture.ts";

test("a swipe is the joystick that way, a still pointer OK, anything unclear nothing", () => {
  for (const [dx, dy, key] of [
    [0, -80, "UP"], [5, 80, "DOWN"], [-80, 10, "LEFT"], [80, -10, "RIGHT"],
    [0, 0, "OK"], [3, -4, "OK"],
    [15, 0, null], [0, -29, null],      // longer than a click, shorter than a swipe
    [60, 60, null], [-60, 50, null],    // diagonal
  ] as const) assert.equal(gestureKey(dx, dy), key, `${dx},${dy}`);
});
