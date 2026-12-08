import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Gma3Bridge } from "../src/bridge.ts";
import { angles, layoutPlacements } from "../src/tools/layouts3d.ts";
import { gdtfUpdate, newestGdtf } from "../src/tools/gdtfupdate.ts";
import type { InvokeResult } from "../src/registry.ts";
import { FakeBridge } from "./helpers/fake-bridge.ts";

test("layouts: row, circle facing out, rays turned along the ray, cylinder rings", () => {
  assert.deepEqual(angles(4, 0, 360, true), [0, 90, 180, 270]);
  const row = layoutPlacements({ kind: "row", fids: [1, 2, 3], from: { x: -2, y: 0, z: 1 }, to: { x: 2, y: 0, z: 1 }, rotation: { x: -90, y: 0, z: 0 } });
  assert.deepEqual(row.map((p) => p.position.x), [-2, 0, 2]);
  const circle = layoutPlacements({ kind: "circle", fids: [1, 2, 3, 4], center: { x: 0, y: 0, z: 2 }, radius: 1, rotation: { x: -90, y: 0, z: 0 } });
  assert.deepEqual(circle.map((p) => p.rotation.z), [90, 180, -90, 0]);
  assert.deepEqual(circle[1].position, { x: 0, y: 1, z: 2 });
  // A fan of 5 rays from 165° to 15° around (0, 0.25, 0.75), radius 1.575 (a sun-ray layout).
  const rays = layoutPlacements({ kind: "rays", fids: [1, 2, 3, 4, 5], center: { x: 0, y: 0.25, z: 0.75 }, radius: 1.575, start_deg: 165, end_deg: 15, rotation: { x: -90, y: 0, z: 0 } });
  assert.deepEqual(rays[0].position, { x: -1.5213, y: 0.25, z: 1.1576 });
  assert.deepEqual(rays.map((p) => p.rotation.y), [105, 142.5, 180, -142.5, -105]);
  const cyl = layoutPlacements({ kind: "cylinder", fids: [1, 2, 3, 4, 5, 6], center: { x: 0, y: 0, z: 0 }, radius: 2, heights: [1, 3], per_ring: 3 });
  assert.deepEqual(cyl.map((p) => p.position.z), [1, 1, 1, 3, 3, 3]);
  assert.throws(() => layoutPlacements({ kind: "arc", fids: [1], center: { x: 0, y: 0, z: 0 } }), /needs radius/);
});

test("gdtf update: unchanged file does nothing; a new file is imported and the fixtures retyped, else replaced", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gdtf-"));
  const fake = new FakeBridge();
  const port = await fake.listen();
  fake.on("patch.types", () => ({ types: [{ no: 4, name: "Generic LED Pixel bar", modes: [{ name: "Standard" }] }] }));
  fake.on("patch.list", () => ({ fixtures: [{ fid: 1, type: "4 Generic LED Pixel bar", mode: "2 Standard" }, { fid: 2, type: "4 Generic LED Pixel bar", mode: "2 Standard" }, { fid: 9, type: "5 Other", mode: "1 X" }] }));
  const bridge = new Gma3Bridge({ host: "127.0.0.1", port, requestTimeoutMs: 400, connectTimeoutMs: 1000 });
  const calls: Array<[string, any]> = [];
  let retypeOk = false;
  const invoke = async (n: string, a: any): Promise<InvokeResult> => {
    calls.push([n, a]);
    if (n === "gma3_patch_import") return { result: { outcome: "succeeded", type: { no: 7 } }, isError: false, text: "" };
    if (n === "gma3_patch_retype" && !retypeOk) return { result: { outcome: "failed" }, isError: true, text: "" };
    return { result: { outcome: "succeeded" }, isError: false, text: "" };
  };
  try {
    fs.writeFileSync(path.join(dir, "Bar@rev1.gdtf"), "a");
    assert.equal(newestGdtf(dir)?.file, "Bar@rev1.gdtf");
    const r = await gdtfUpdate(bridge, invoke, { folder: dir, type: "Generic LED Pixel bar", exclusive: true }, 400);
    assert.equal(r.isError, false, JSON.stringify(r.result));
    assert.deepEqual(calls.map((c) => c[0]), ["gma3_patch_library_add", "gma3_patch_import", "gma3_patch_retype", "gma3_patch_replace_type"]);
    assert.deepEqual(calls[3][1], { fids: [1, 2], type: 7, mode: "Standard", exclusive: true });
    calls.length = 0;
    const again = await gdtfUpdate(bridge, invoke, { folder: dir, type: "Generic LED Pixel bar", exclusive: true }, 400);
    assert.equal(again.result.outcome, "unchanged");
    assert.equal(calls.length, 0);
  } finally {
    bridge.close();
    await fake.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
