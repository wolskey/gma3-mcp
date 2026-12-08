import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyLibrary, hueOf, hueSpread, lookToPresetArgs, resolveColor, styleProblems, type Palette } from "../src/tools/palette.ts";
import type { InvokeResult } from "../src/registry.ts";

const PAL: Palette = { name: "Warm", colors: { magenta: { red: 100, blue: 70 }, violet: { red: 60, blue: 100 }, white: { white: 100 } } };

test("hues and spreads: one family passes, a rainbow does not", () => {
  assert.equal(Math.round(hueOf({ red: 100 })!), 0);
  assert.equal(Math.round(hueOf({ green: 100 })!), 120);
  assert.equal(hueOf({ red: 50, green: 50, blue: 50 }), undefined, "grey has no hue");
  assert.equal(hueSpread([350, 10]), 20, "across 0");
  assert.equal(hueSpread([0, 120, 240]), 240);
  assert.deepEqual(styleProblems({ parts: [{ targets: ["Group 1"], color: "magenta" }, { targets: ["Group 2"], color: "violet" }] }, PAL, "hook"), []);
  const rainbow = styleProblems({ parts: [{ targets: ["Group 1"], color: { red: 100 } }, { targets: ["Group 2"], color: { green: 100 } }, { targets: ["Group 3"], color: { blue: 100 } }] }, PAL, "bad");
  assert.match(rainbow.join(), /span 240° of hue/);
  const ph = styleProblems({ phasers: [{ group: 1, steps: [{ values: { ColorRGB_R: 100, ColorRGB_B: 70 } }, { values: { ColorRGB_R: 60, ColorRGB_B: 100 } }], phaser: { phase: { from: 0, to: 330 } } }] }, PAL, "wave");
  assert.match(ph.join(), /phase over 330°/);
  assert.throws(() => resolveColor("orange", PAL, "intro"), /not in the palette/);
});

test("library looks become look-preset calls: colours from the palette, targets remapped, numbered in order", async () => {
  const args = lookToPresetArgs({ parts: [{ targets: ["Group 3"], intensity: 100, color: "magenta" }], phasers: [{ group: 3, template: { type: "runner" } }] }, { preset: "21.5", name: "intro", palette: PAL, target_map: { "Group 3": "Group 12" } });
  assert.deepEqual((args.parts as any)[0], { targets: ["Group 12"], intensity: 100, color: { red: 100, blue: 70 } });
  assert.equal((args.phasers as any)[0].group, 12);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "looklib-"));
  try {
    const file = path.join(dir, "lib.json");
    fs.writeFileSync(file, JSON.stringify({ palette: PAL, looks: { intro: { parts: [{ targets: ["Group 1"], color: "violet" }] }, hook: { parts: [{ targets: ["Group 1"], color: "magenta", intensity: 100 }] } } }));
    const calls: any[] = [];
    const invoke = async (_n: string, a: any): Promise<InvokeResult> => (calls.push(a), { result: { outcome: "succeeded", summary: "ok" }, isError: false, text: "" });
    const r = await applyLibrary(invoke, { library: file, start_preset: "21.40" });
    assert.equal(r.isError, false);
    assert.deepEqual(calls.map((c) => [c.preset, c.name]), [["21.40", "intro"], ["21.41", "hook"]]);
    const bad = await applyLibrary(invoke, { library: { looks: { x: { parts: [{ targets: [1], color: { red: 100 } }, { targets: [2], color: { green: 100 } }] } } }, looks: { x: "21.9" }, style: "enforce" });
    assert.equal(bad.isError, true);
    assert.equal(calls.length, 2, "enforce stores nothing");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
