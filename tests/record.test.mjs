import test from "node:test";
import assert from "node:assert/strict";
globalThis.document = { getElementById: () => null };
const { buildSetup, place, resize, stamp } = await import("../ui/record.mjs");
const choice = {
  screen: { on: true, display: 0, fps: 60, output: 0, quality: 18 },
  camera: {
    on: true,
    id: "gone",
    mode: "",
    quality: 23,
    mirror: true,
    lag: 90,
    x: 0.7,
    y: 0.7,
    w: 0.2,
  },
  mic: { on: true, id: "b", gain: 3, noise: 1, bitrate: 192, delay: 40 },
};
const devices = {
  displays: [{ display: 0, width: 2560, height: 1440 }],
  cameras: [
    { id: "a", name: "A", modes: [{ width: 1280, height: 720, fps: 30 }] },
  ],
  mics: [{ id: "a" }, { id: "b" }],
};
test("missing devices fall back and unused sources are left out", () => {
  const setup = buildSetup(choice, devices);
  assert.equal(setup.camera.device, "a");
  assert.equal(setup.camera.mode.height, 720);
  assert.equal(setup.camera.lag, 90);
  assert.deepEqual(setup.mic, {
    device: "b",
    gain: 3,
    noise: 1,
    bitrate: 192,
    delay: 40,
  });
  const none = buildSetup(choice, { displays: [], cameras: [], mics: [] });
  assert.deepEqual(none, { screen: null, camera: null, mic: null });
});
test("recording never upscales the display", () => {
  const at = (output) =>
    buildSetup({ ...choice, screen: { ...choice.screen, output } }, devices)
      .screen.output;
  assert.equal(at(1440), 0);
  assert.equal(at(2160), 0);
  assert.equal(at(1080), 1080);
});
test("the camera stays on the canvas", () => {
  const wide = 16 / 9;
  assert.deepEqual(place({ x: 2, y: 2, w: 0.25 }, wide, wide), {
    x: 0.75,
    y: 0.75,
    w: 0.25,
  });
  const tall = place({ x: 0, y: 0.5, w: 1 }, wide, 9 / 16);
  assert.ok(tall.w < 0.32 && tall.y < 1e-9);
});
test("a corner drag keeps the opposite corner in place", () => {
  const wide = 16 / 9,
    at = { x: 0.76, y: 0.76, w: 0.2 };
  const grown = resize(at, 0.5, 1, 1, wide, wide);
  assert.ok(Math.abs(grown.x + grown.w - 0.96) < 1e-9);
  assert.ok(Math.abs(grown.w - 0.5) < 1e-9);
  // From the other side it stops at the edge of the canvas.
  assert.ok(Math.abs(resize(at, 0.9, 0, 0, wide, wide).w - 0.24) < 1e-9);
});
test("recording names sort by time", () => {
  assert.equal(stamp(new Date(2026, 0, 5, 9, 3, 7)), "2026-01-05 09-03-07");
});
