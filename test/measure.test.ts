import { test } from "node:test";
import assert from "node:assert/strict";
import { analyze, autocorrPeriod, crossingPeriod, resample } from "../src/tools/measure.ts";
import { SCREENSHOT_PS1 } from "../src/tools/screenshot.ts";

/** A sine at `period` s sampled with jitter, 0..100. */
function series(period: number, seconds: number, dt: number) {
  const t: number[] = [];
  const v: number[] = [];
  for (let x = 0, i = 0; x < seconds; i++, x = i * dt + (i % 3) * 0.004) {
    t.push(x);
    v.push(50 + 50 * Math.sin((2 * Math.PI * x) / period));
  }
  return { t, v };
}

test("period estimates of a 137 BPM pulse (one cycle per beat) within 3 %", () => {
  const p = 60 / 137;
  const { t, v } = series(p, 4, 0.04);
  assert.equal(resample([0, 1], [0, 10], 0.25).length, 5);
  const ac = autocorrPeriod(resample(t, v, 0.04))! * 0.04;
  assert.ok(Math.abs(ac - p) / p < 0.03, `autocorr ${ac}`);
  assert.ok(Math.abs(crossingPeriod(t, v)! - p) / p < 0.03);
  const r = analyze({ key: "1|Dimmer", t, v }, 0.04, p);
  assert.ok(Math.abs(r.error_pct!) < 3, JSON.stringify(r));
  assert.ok(Math.abs(r.bpm_equivalent! - 137) < 4);
  assert.equal(autocorrPeriod([1, 1, 1, 1, 1, 1, 1, 1, 1]), undefined, "a flat channel has no period");
});

test("the screenshot script renders the window and falls back to a screen copy", () => {
  assert.match(SCREENSHOT_PS1, /PrintWindow\(\$h, \$dc, 2\)/);
  assert.match(SCREENSHOT_PS1, /CopyFromScreen/);
});
