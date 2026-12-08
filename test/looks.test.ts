import { test } from "node:test";
import assert from "node:assert/strict";
import { Gma3Bridge } from "../src/bridge.ts";
import { colorValues, expandTargets, storeLookPreset } from "../src/tools/looks.ts";
import type { InvokeResult } from "../src/registry.ts";
import { FakeBridge } from "./helpers/fake-bridge.ts";

/** A QUADRO-like fixture 101: 101.5 (glow, cells 1-4) and 101.6 (no cells); a group of the parents 101.5 + 102.5. */
async function world() {
  const fake = new FakeBridge();
  const port = await fake.listen();
  // Children are listed by "Fixture <id>"; No reads "5 (4)" for a subfixture with 4 cells (live onPC 2.5.1).
  const tree: Record<string, Array<{ name: string; class: string; addr: string; fields: { No: string } }>> = {};
  for (const f of ["101", "102"]) {
    tree[`Fixture ${f}`] = [
      { name: "Glow", class: "SubFixture", addr: `14.9.${f}.5`, fields: { No: "5 (4)" } },
      { name: "X", class: "SubFixture", addr: `14.9.${f}.6`, fields: { No: "6" } },
    ];
    tree[`Fixture ${f}.5`] = Array.from({ length: 4 }, (_, i) => ({ name: `Cell ${i + 1}`, class: "SubFixture", addr: `14.9.${f}.5.${i + 1}`, fields: { No: String(i + 1) } }));
  }
  fake.on("children", (args) => {
    const items = tree[String(args.ref)] ?? [];
    return { total: items.length, offset: 0, count: items.length, items };
  });
  fake.on("group.read", (args) => {
    if (args.ref !== "Group 9") throw new Error("no object found");
    return { count: 2, truncated: false, unreadable: 0, items: [{ path: "101.5", addr: "14.9.101.5" }, { path: "102.5", addr: "14.9.102.5" }] };
  });
  const bridge = new Gma3Bridge({ host: "127.0.0.1", port, requestTimeoutMs: 400, connectTimeoutMs: 1000 });
  const calls: Array<{ name: string; args: any }> = [];
  const replies: Record<string, InvokeResult> = {};
  const invoke = async (name: string, args: Record<string, unknown>): Promise<InvokeResult> => {
    calls.push({ name, args });
    return replies[name] ?? { result: { outcome: "succeeded" }, isError: false, text: "" };
  };
  return { fake, bridge, calls, replies, invoke, close: async () => { bridge.close(); await fake.close(); } };
}

test("targets: a group of parents and a fixture expand to their deepest cells, without duplicates", async () => {
  const w = await world();
  try {
    const leaves = await expandTargets(w.bridge, ["Group 9", "Fixture 101.5", "102"], "leaves", 400);
    assert.deepEqual(leaves.ids, ["101.5.1", "101.5.2", "101.5.3", "101.5.4", "102.5.1", "102.5.2", "102.5.3", "102.5.4", "102.6"]);
    assert.deepEqual(leaves.expansions.map((e) => e.count), [8, 4, 5]);
    const none = await expandTargets(w.bridge, ["Group 9", "101.5.1 Thru 3"], "none", 400);
    assert.deepEqual(none.ids, ["101.5", "102.5", "101.5.1", "101.5.2", "101.5.3"]);
    await assert.rejects(expandTargets(w.bridge, ["Group 4"], "leaves", 400), /no object found/);
  } finally {
    await w.close();
  }
});

test("look preset: one store_preset batch with expanded looks, then phasers merged into the same preset", async () => {
  const w = await world();
  try {
    const { result, isError } = await storeLookPreset(w.bridge, w.invoke, {
      preset: "21.5",
      name: "Intro",
      exclusive: true,
      parts: [{ targets: ["Group 9"], intensity: 100, color: { red: 100, blue: 60, white: 0 } }],
      phasers: [{ targets: ["101"], steps: [{ values: { Dimmer: 100 } }, { values: { Dimmer: 0 } }], phaser: { speed_bpm: 137, phase: { from: 0, to: 270 } } }],
    }, 400);
    assert.equal(isError, false, JSON.stringify(result));
    assert.deepEqual(w.calls.map((c) => c.name), ["gma3_store_preset", "gma3_build_phaser"]);
    const item = w.calls[0].args.presets[0];
    assert.equal(item.preset, "21.5");
    assert.equal(item.existing, "refuse");
    assert.deepEqual(item.looks[0].fixtures.length, 8);
    assert.deepEqual(item.looks[0].values, [{ attribute: "ColorRGB_R", value: 100 }, { attribute: "ColorRGB_B", value: 60 }, { attribute: "ColorRGB_W", value: 0 }]);
    const ph = w.calls[1].args;
    assert.equal(ph.existing, "merge");
    assert.equal(ph.preset, "21.5");
    assert.equal(ph.fixtures.length, 5);
    assert.equal(ph.exclusive, true);
  } finally {
    await w.close();
  }
});

test("look preset: a failed store stops the phasers; preview sends nothing; exclusive is required", async () => {
  const w = await world();
  try {
    w.replies.gma3_store_preset = { result: { outcome: "failed", summary: "look did not apply" }, isError: true, text: "" };
    const failed = await storeLookPreset(w.bridge, w.invoke, { preset: "21.6", exclusive: true, parts: [{ targets: ["Group 9"], intensity: 50 }], phasers: [{ group: 9, template: { type: "runner" } }] }, 400);
    assert.equal(failed.isError, true);
    assert.deepEqual(w.calls.map((c) => c.name), ["gma3_store_preset"]);
    w.calls.length = 0;
    const pv = await storeLookPreset(w.bridge, w.invoke, { preset: "21.6", preview: true, phasers: [{ group: 9, template: { type: "runner" } }] }, 400);
    assert.equal(pv.result.outcome, "preview");
    assert.equal(w.calls.length, 0);
    assert.equal((pv.result.plan as any).gma3_build_phaser[0].existing, "refuse", "the first phaser of a phaser-only preset creates it");
    const noEx = await storeLookPreset(w.bridge, w.invoke, { preset: "21.6", parts: [{ targets: ["101"], intensity: 1 }] }, 400);
    assert.match(String(noEx.result.error), /exclusive/);
  } finally {
    await w.close();
  }
});

test("color values are percent and bounded", () => {
  assert.deepEqual(colorValues({ green: 50 }), [{ attribute: "ColorRGB_G", value: 50 }]);
  assert.throws(() => colorValues({ red: 120 }), /0..100/);
});
