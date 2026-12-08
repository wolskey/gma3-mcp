import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Gma3Bridge } from "../src/bridge.ts";
import { overlaps, storeView, viewFileName, viewXml, windowType } from "../src/tools/views.ts";
import { FakeBridge } from "./helpers/fake-bridge.ts";

const TC_VIEW = [
  { window: "3d", x: 0, y: 0, w: 22, h: 13, camera: "ZYAVA" },
  { window: "sequence_sheet", x: 22, y: 0, w: 14, h: 13 },
  { window: "WindowTimecode", x: 0, y: 13, w: 36, h: 7 },
];

test("view XML in the console's export format; short window names; overlaps", () => {
  assert.equal(windowType("3d"), "Window3D");
  assert.equal(windowType("sound_pool"), "WindowSoundPool");
  assert.equal(windowType("Timecode"), "WindowTimecode");
  const xml = viewXml({ name: "Rolka TC", windows: TC_VIEW });
  assert.match(xml, /<GMA3 DataVersion="2.5.1.1">/);
  assert.match(xml, /<View Name="Rolka TC" ScreenContentMask="1"/);
  assert.match(xml, /<ViewWidget Name="Window3D" Display="1" X="0" Y="0" W="22" H="13" MinW="4" MinH="4">\n\s+<View3DSettings[^>]*>\n\s+<Camera>ZYAVA<\/Camera>/);
  assert.match(xml, /<ViewWidget Name="WindowTimecode" Display="1" X="0" Y="13" W="36" H="7" MinW="4" MinH="4" \/>/);
  assert.deepEqual(overlaps(TC_VIEW as any), []);
  assert.deepEqual(overlaps([{ window: "3d", x: 0, y: 0, w: 10, h: 10 }, { window: "timecode", x: 5, y: 5, w: 10, h: 10 }] as any), ["Window3D and WindowTimecode overlap"]);
  assert.equal(viewFileName("Kombi 3Q/5Z: TC"), "Kombi_3Q_5Z_TC.xml");
});

test("store view: XML written, imported, read back, assigned to the view button", async () => {
  const fake = new FakeBridge();
  const port = await fake.listen();
  let view: string | null = null;
  fake.on("object", (args) => {
    if (args.ref !== "View 7" || view === null) throw new Error("no object found for 'View 7'");
    return { name: view, class: "View" };
  });
  fake.on("cmd", (args) => {
    if (String(args.command).startsWith("Import View Library")) view = "Rolka TC";
    return {};
  });
  const bridge = new Gma3Bridge({ host: "127.0.0.1", port, requestTimeoutMs: 400, connectTimeoutMs: 1000 });
  const lib = fs.mkdtempSync(path.join(os.tmpdir(), "gma3lib-"));
  try {
    const env = { ...process.env, GMA3_LIBRARY_DIR: lib };
    const r = await storeView(bridge, { view: 7, name: "Rolka TC", windows: TC_VIEW as any, view_button: 4, exclusive: true }, 400, env);
    assert.equal(r.isError, false, JSON.stringify(r.result));
    assert.ok(fs.readFileSync(path.join(lib, "userprofiles", "views", "Rolka_TC.xml"), "utf8").includes("WindowSequenceSheet"));
    assert.deepEqual(fake.requests.filter((q) => q.op === "cmd").map((q) => q.args.command), ['Import View Library "Rolka_TC.xml" At View 7 /NoConfirmation', "Assign View 7 At ViewButton 1.4"]);
    const again = await storeView(bridge, { view: 7, name: "Rolka TC", windows: TC_VIEW as any, exclusive: true }, 400, env);
    assert.match(String(again.result.summary), /exists/);
    const bad = await storeView(bridge, { view: 8, name: "x", windows: [{ window: "WindowNope", x: 0, y: 0, w: 1, h: 1 }], exclusive: true }, 400, env);
    assert.match(String(bad.result.summary), /unknown window types: WindowNope/);
  } finally {
    bridge.close();
    await fake.close();
    fs.rmSync(lib, { recursive: true, force: true });
  }
});
