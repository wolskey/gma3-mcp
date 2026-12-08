import { test } from "node:test";
import assert from "node:assert/strict";
import { boundingBox, framing } from "../src/tools/camera.ts";
import { overlaps, presetWindows } from "../src/tools/views.ts";

test("camera framing: the box fits the field of view, from the audience side at the centre height", () => {
  const box = boundingBox([{ x: -2, y: 0, z: 1 }, { x: 2, y: 0.5, z: 3 }, { x: NaN, y: 0, z: 0 }]);
  assert.deepEqual(box, { min: { x: -2, y: 0, z: 1 }, max: { x: 2, y: 0.5, z: 3 } });
  const f = framing(box, { fov: 45, aspect: 16 / 9, margin: 1, pad: 0 });
  // Width 4 m with a horizontal FOV of about 72.6 degrees: about 2.72 m; height 2 m needs 2.41 m.
  assert.ok(Math.abs(f.distance - 2.716) < 0.001, String(f.distance));
  assert.deepEqual(f.position, { x: 0, y: -2.716, z: 2 });
  assert.throws(() => boundingBox([]), /no fixture/);
});

test("ready view layouts fill the screen without overlaps", () => {
  for (const l of ["timecode", "programming"] as const) {
    const w = presetWindows(l, "Front");
    assert.deepEqual(overlaps(w), [], l);
    assert.equal(w.reduce((n, x) => n + x.w * x.h, 0), 36 * 20, `${l} covers 36 x 20`);
    assert.equal(w.find((x) => x.window === "Window3D")?.camera, "Front");
  }
});
