import { test } from "node:test";
import assert from "node:assert/strict";
import { Gma3Bridge } from "../src/bridge.ts";
import { planAdds, replaceType, singleAddress } from "../src/tools/replacetype.ts";
import type { InvokeResult } from "../src/registry.ts";
import { FakeBridge } from "./helpers/fake-bridge.ts";

test("addresses and the add plan keep FID, address, name and stage", () => {
  assert.equal(singleAddress("1.1"), "1.001");
  assert.equal(singleAddress("2.045"), "2.045");
  assert.equal(singleAddress(""), undefined);
  assert.equal(singleAddress("1.001,2.001"), undefined);
  assert.deepEqual(planAdds([{ fid: 2, name: "Bar 2", patch: "1.045", stage: "Stage 1" }], { fids: [2], type: "Generic LED Pixel bar", mode: "Standard" }), [
    { type: "Generic LED Pixel bar", mode: "Standard", fid: 2, count: 1, address: "1.045", name: "Bar 2", stage: "Stage 1", exclusive: true },
  ]);
});

async function world(fail?: string) {
  const fake = new FakeBridge();
  const port = await fake.listen();
  fake.on("patch.list", () => ({ total: 2, offset: 0, count: 2, fixtures: [{ fid: 2, name: "Z2", type: "Generic LED Pixel bar Mk1", mode: "Std", patch: "1.045" }, { fid: 4, name: "Z4", type: "Generic LED Pixel bar Mk1", mode: "Std", patch: "1.133" }] }));
  fake.on("patch.types", () => ({ count: 1, types: [{ no: 9, name: "Generic LED Pixel bar", modes: [{ name: "Standard" }] }] }));
  fake.on("objects", (args) => {
    const items = [2, 4].map((fid) => ({ class: "Fixture", fields: args.fields.includes("ROTDIRECT") ? { FID: fid, ROTDIRECT: "0,0,0,1" } : { FID: fid, Name: `Z${fid}`, POSX: fid, POSY: 0.25, POSZ: 2, ROTX: -90, ROTY: 105, ROTZ: 15, MESHMIRRORX: "No" } }));
    return { items };
  });
  const bridge = new Gma3Bridge({ host: "127.0.0.1", port, requestTimeoutMs: 400, connectTimeoutMs: 1000 });
  const calls: Array<{ name: string; args: any }> = [];
  const invoke = async (name: string, args: any): Promise<InvokeResult> => {
    calls.push({ name, args });
    const bad = fail && name === fail;
    return { result: { outcome: bad ? "failed" : "succeeded" }, isError: !!bad, text: "" };
  };
  return { bridge, calls, invoke, close: async () => { bridge.close(); await fake.close(); } };
}

test("replace type: remove, add each at its old address, restore the poses", async () => {
  const w = await world();
  try {
    const { result, isError } = await replaceType(w.bridge, w.invoke, { fids: [2, 4], type: "Generic LED Pixel bar", mode: "Standard", exclusive: true }, 400);
    assert.equal(isError, false, JSON.stringify(result, null, 1));
    assert.deepEqual(w.calls.map((c) => c.name), ["gma3_patch_remove", "gma3_patch_add", "gma3_patch_add", "gma3_place_fixtures"]);
    assert.deepEqual(w.calls[2].args.address, "1.133");
    assert.deepEqual(w.calls[3].args.placements[0], { fid: 2, position: { x: 2, y: 0.25, z: 2 }, rotation: { x: -90, y: 105, z: 15 }, mirror_mesh: false });
  } finally {
    await w.close();
  }
});

test("replace type: an unknown mode changes nothing; a failed removal adds nothing", async () => {
  const w = await world("gma3_patch_remove");
  try {
    const bad = await replaceType(w.bridge, w.invoke, { fids: [2], type: "Generic LED Pixel bar", mode: "Pixel", exclusive: true }, 400);
    assert.match(String(bad.result.summary), /no mode Pixel/);
    assert.equal(w.calls.length, 0);
    const r = await replaceType(w.bridge, w.invoke, { fids: [2, 4], type: 9, mode: "Standard", exclusive: true }, 400);
    assert.equal(r.isError, true);
    assert.deepEqual(w.calls.map((c) => c.name), ["gma3_patch_remove"]);
  } finally {
    await w.close();
  }
});
