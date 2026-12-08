import { test } from "node:test";
import assert from "node:assert/strict";
import { Gma3Bridge } from "../src/bridge.ts";
import { compareContent, copyPresets, parsePresetRef, summarize, type PresetContent } from "../src/tools/presetcopy.ts";
import type { InvokeResult } from "../src/registry.ts";
import { FakeBridge } from "./helpers/fake-bridge.ts";

const row = (fixture: string, attribute: string, stepCount = 1) => ({ fixture, attribute, stepCount, mode: "selective", hasRelative: false });
const SRC: PresetContent = { name: "Look", presetMode: "Selective", rows: [row("1.2.1", "Dimmer", 2), row("1.2.2", "Dimmer", 2), row("1.2.1", "ColorRGB_R")] };

test("preset refs, summaries and the row-by-row comparison", () => {
  assert.deepEqual(parsePresetRef("Preset 21.6"), { pool: 21, no: 6 });
  assert.throws(() => parsePresetRef("21"), /pool/);
  assert.deepEqual(summarize(SRC), { rows: 3, fixtures: 2, attributes: ["Dimmer", "ColorRGB_R"], phaser: true, relative: false, mode: "selective" });
  assert.deepEqual(compareContent(SRC, SRC), { missing: [], extra: [] });
  const lossy = { ...SRC, rows: SRC.rows!.slice(0, 2) };
  assert.deepEqual(compareContent(SRC, lossy), { missing: ["1.2.1|ColorRGB_R|1|"], extra: [] });
});

test("copy: the source called on its fixtures and stored anew; a copy that lost rows fails", async () => {
  const fake = new FakeBridge();
  const port = await fake.listen();
  let copy: PresetContent | null = null;
  fake.on("preset.read", (args) => (args.ref === "Preset 21.6" ? SRC : copy));
  const bridge = new Gma3Bridge({ host: "127.0.0.1", port, requestTimeoutMs: 400, connectTimeoutMs: 1000 });
  const calls: any[] = [];
  const invoke = async (_n: string, args: any): Promise<InvokeResult> => {
    calls.push(args);
    return { result: { outcome: "succeeded" }, isError: false, text: "" };
  };
  try {
    copy = SRC;
    const r = await copyPresets(bridge, invoke, { copies: [{ source: "21.6", target: "21.7" }], exclusive: true }, 400);
    assert.equal(r.isError, false, JSON.stringify(r.result));
    const item = calls[0].presets[0];
    assert.deepEqual([item.preset, item.mode, item.layers, item.looks], ["21.7", "selective", ["absolute", "phaser"], [{ fixtures: ["1.2.1", "1.2.2"], presets: [{ pool: 21, preset: 6 }] }]]);
    copy = { ...SRC, rows: SRC.rows!.slice(1) };
    const bad = await copyPresets(bridge, invoke, { copies: [{ source: "21.6", target: "21.8" }], exclusive: true }, 400);
    assert.equal(bad.isError, true);
    assert.match(JSON.stringify(bad.result), /missing/);
  } finally {
    bridge.close();
    await fake.close();
  }
});
