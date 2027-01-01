import assert from "node:assert/strict";
import { test } from "node:test";
import { gestureKey, keyboardKey } from "../web/gesture.ts";

test("a swipe is the joystick that way, a still pointer OK, anything unclear nothing", () => {
  for (const [dx, dy, key] of [
    [0, -80, "UP"], [5, 80, "DOWN"], [-80, 10, "LEFT"], [80, -10, "RIGHT"],
    [0, 0, "OK"], [3, -4, "OK"],
    [15, 0, null], [0, -29, null],      // longer than a click, shorter than a swipe
    [60, 60, null], [-60, 50, null],    // diagonal
  ] as const) assert.equal(gestureKey(dx, dy), key, `${dx},${dy}`);
});

test("arrows, Enter and Backspace are buttons, other keys and the browser's shortcuts are not", () => {
  const none = { ctrlKey: false, altKey: false, metaKey: false, shiftKey: false };
  for (const [key, button] of [
    ["ArrowUp", "UP"], ["ArrowDown", "DOWN"], ["ArrowLeft", "LEFT"], ["ArrowRight", "RIGHT"], ["Enter", "OK"], ["Backspace", "BACK"],
    ["Tab", null], [" ", null], ["a", null], ["toString", null],
  ] as const) assert.equal(keyboardKey({ key, ...none }), button, key);
  for (const mod of Object.keys(none)) assert.equal(keyboardKey({ key: "ArrowLeft", ...none, [mod]: true }), null, mod);
});
