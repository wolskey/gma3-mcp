import { test } from "node:test";
import assert from "node:assert/strict";
import { Gma3Bridge } from "../src/bridge.ts";
import { audioStatus, deviceKey, matchDevice, preflight } from "../src/tools/diagnostics.ts";
import { FakeBridge } from "./helpers/fake-bridge.ts";

test("audio device names match across the console's broken encoding", () => {
  assert.equal(deviceKey("<G\uFFFD\uFFFDo\uFFFD\uFFFDniki (Party Speaker Bluetooth)>"), "party speaker bluetooth");
  const eps = [{ name: "Głośniki (Realtek(R) Audio)", status: "OK" }, { name: "Głośniki (Party Speaker Bluetooth)", status: "OK" }];
  assert.equal(matchDevice("<G\uFFFD\uFFFDo\uFFFD\uFFFDniki (Party Speaker Bluetooth)>", eps)?.name, "Głośniki (Party Speaker Bluetooth)");
  assert.equal(matchDevice("<Speaker (Gone)>", eps), undefined);
});

async function world(o: { device: string; soundOut: number; sounds: Array<[number, string, string, string]>; modal?: unknown; copyOpen?: boolean; programmer?: number }) {
  const fake = new FakeBridge();
  const port = await fake.listen();
  fake.on("object", () => ({ properties: { AudioOutDeviceName: o.device } }));
  fake.on("children", (args) => {
    if (args.ref === "ShowData.Masters.Grand") return { items: [{ name: "SoundOut", fields: { NormedValue: String(o.soundOut) } }, { name: "Master", fields: { NormedValue: "100" } }] };
    return { items: o.sounds.map(([no, name, size, dur]) => ({ name, index: no, fields: { No: String(no), FileSize: size, Duration: dur } })) };
  });
  fake.on("objects", () => ({ items: [{ name: "Song", index: 1, fields: { TCSlot: "-1", Playing: "No" } }] }));
  fake.on("patch.state", () => ({ destination: "Root", copyOpen: !!o.copyOpen, modal: false }));
  fake.on("show.files", () => ({ current: "test show", modal: o.modal ?? false, modalKnown: true }));
  fake.on("programmer", () => ({ total: o.programmer ?? 0, environment: "Normal", rows: [{ fixture: "1", attribute: "Dimmer" }] }));
  const bridge = new Gma3Bridge({ host: "127.0.0.1", port, requestTimeoutMs: 400, connectTimeoutMs: 1000 });
  return { bridge, close: async () => { bridge.close(); await fake.close(); } };
}

test("audio status: None output, SoundOut 0, an empty sound, a timecode not on internal time", async () => {
  const w = await world({ device: "None", soundOut: 0, sounds: [[1, "Song", "20MB", "3m10.5"], [2, "Broken", "0B", "0.00"]] });
  try {
    const r = await audioStatus(w.bridge, 400, []);
    assert.equal(r.ok, false);
    const text = r.warnings.join("\n");
    assert.match(text, /audio output is None/);
    assert.match(text, /SoundOut is at 0/);
    assert.match(text, /Sound 2 "Broken" is EMPTY/);
    assert.match(text, /Timecode 1 "Song" does not run on internal time/);
    assert.equal(r.pool.usedMb, 20);
  } finally {
    await w.close();
  }
});

test("preflight reports dialogs, an open patch copy and programmer values, and changes nothing", async () => {
  const w = await world({ device: "x", soundOut: 100, sounds: [], modal: { title: "Sequence Sheet Settings" }, copyOpen: true, programmer: 12 });
  try {
    const r = await preflight(w.bridge, 400);
    assert.equal(r.readyToSave, false);
    assert.match(r.blockers.join("\n"), /Sequence Sheet Settings[\s\S]*patch copy is open/);
    assert.match(r.notes.join("\n"), /holds 12 value/);
  } finally {
    await w.close();
  }
});
