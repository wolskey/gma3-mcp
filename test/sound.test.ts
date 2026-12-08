import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Gma3Bridge } from "../src/bridge.ts";
import { ffmpegArgs, importSound, isMa3Wav, parseDuration, parseFileSize, placeCueStart, readWavInfo, soundFileName } from "../src/tools/sound.ts";
import type { InvokeResult } from "../src/registry.ts";
import { FakeBridge } from "./helpers/fake-bridge.ts";

function wav(seconds: number, channels: 1 | 2, rate = 44100, bits = 16): Buffer {
  const data = Math.round(seconds * rate) * channels * (bits / 8);
  const b = Buffer.alloc(44 + data);
  b.write("RIFF", 0, "ascii");
  b.writeUInt32LE(36 + data, 4);
  b.write("WAVE", 8, "ascii");
  b.write("fmt ", 12, "ascii");
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(channels, 22);
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * channels * (bits / 8), 28);
  b.writeUInt16LE(channels * (bits / 8), 32);
  b.writeUInt16LE(bits, 34);
  b.write("data", 36, "ascii");
  b.writeUInt32LE(data, 40);
  return b;
}

test("sizes, durations, WAV headers, file names, ffmpeg arguments", () => {
  assert.equal(parseFileSize("157B"), 157);
  assert.equal(parseFileSize("15.7MB"), Math.round(15.7 * 1048576));
  assert.equal(parseFileSize("1,5 KB"), 1536);
  assert.equal(parseFileSize("0B"), 0);
  assert.equal(parseFileSize("?"), undefined);
  assert.equal(parseDuration("189.10"), 189.1);
  assert.equal(parseDuration("3m09.10"), 189.1);
  assert.equal(parseDuration("0:03:09.1"), 189.1);
  assert.equal(parseDuration(""), undefined);
  const info = readWavInfo(wav(0.01, 2));
  assert.deepEqual(info, { format: 1, channels: 2, sampleRate: 44100, bits: 16 });
  assert.equal(isMa3Wav(info), true);
  assert.equal(isMa3Wav(info, 1), false);
  assert.equal(isMa3Wav(readWavInfo(wav(0.01, 2, 48000))), false);
  assert.equal(readWavInfo(Buffer.from("ID3....")), undefined);
  assert.equal(soundFileName("C:/x/Dobrze wiem (Remix).mp3", false), "Dobrze_wiem_Remix.wav");
  assert.equal(soundFileName("żółć.mp3", true), "zolc_mono.wav");
  assert.deepEqual(ffmpegArgs("a.mp3", "b.wav", true).slice(-8), ["-vn", "-ar", "44100", "-ac", "1", "-c:a", "pcm_s16le", "b.wav"]);
});

async function world(pool: Array<{ no: number; name: string; size: string; dur: string }>, onCmd: (command: string, pool: any[]) => void) {
  const fake = new FakeBridge();
  const port = await fake.listen();
  fake.on("children", (args) => {
    assert.equal(args.ref, "ShowData.MediaPools.Sounds");
    const items = pool.map((s) => ({ name: s.name, index: s.no, fields: { No: String(s.no), FileSize: s.size, Duration: s.dur } }));
    return { total: items.length, offset: 0, count: items.length, items };
  });
  fake.on("cmd", (args) => {
    onCmd(String(args.command), pool);
    return { ok: true };
  });
  const bridge = new Gma3Bridge({ host: "127.0.0.1", port, requestTimeoutMs: 400, connectTimeoutMs: 1000 });
  const lib = fs.mkdtempSync(path.join(os.tmpdir(), "gma3lib-"));
  const src = path.join(lib, "song.wav");
  fs.writeFileSync(src, wav(1, 2));
  const env = { ...process.env, GMA3_LIBRARY_DIR: lib };
  return { fake, bridge, src, env, lib, close: async () => { bridge.close(); await fake.close(); fs.rmSync(lib, { recursive: true, force: true }); } };
}

test("import: a 44.1k/16 WAV that fits is copied into the sounds folder, imported and read back", async () => {
  const w = await world([{ no: 1, name: "Kombi", size: "20MB", dur: "200.00" }], (c, pool) => {
    if (c.startsWith("Import Sound Library")) pool.push({ no: 3, name: "song", size: "172.3KB", dur: "1.00" });
  });
  try {
    const { result, isError } = await importSound(w.bridge, undefined, { file: w.src, sound: 3, name: "Song", exclusive: true }, 400, w.env);
    assert.equal(isError, false, JSON.stringify(result, null, 1));
    assert.ok(fs.existsSync(path.join(w.lib, "media", "sounds", "song.wav")));
    const cmds = w.fake.requests.filter((r) => r.op === "cmd").map((r) => r.args.command);
    assert.deepEqual(cmds, ['Import Sound Library "song.wav" At Sound 3 /NoConfirmation', 'Label Sound 3 "Song"']);
  } finally {
    await w.close();
  }
});

test("import: over the 100 MB limit nothing is sent; an existing sound needs replace", async () => {
  const w = await world([{ no: 1, name: "Big", size: "99.99MB", dur: "600" }], () => assert.fail("nothing may be sent"));
  try {
    const full = await importSound(w.bridge, undefined, { file: w.src, sound: 2, exclusive: true, channels: "stereo" }, 400, w.env);
    assert.equal(full.isError, true);
    assert.match(String(full.result.summary), /EMPTY sound/);
    const taken = await importSound(w.bridge, undefined, { file: w.src, sound: 1, exclusive: true }, 400, w.env);
    assert.match(String(taken.result.summary), /replace: true/);
  } finally {
    await w.close();
  }
});

test("import: the Library form leaves nothing -> the /File /Path form; an empty sound is a failure", async () => {
  const w = await world([], (c, pool) => {
    if (c.startsWith("Import Sound 4 /File")) pool.push({ no: 4, name: "song", size: "172.3KB", dur: "1.00" });
  });
  try {
    const r = await importSound(w.bridge, undefined, { file: w.src, sound: 4, exclusive: true }, 400, w.env);
    assert.equal(r.isError, false, JSON.stringify(r.result));
    assert.match(w.fake.requests.filter((q) => q.op === "cmd").map((q) => q.args.command).join("\n"), /Import Sound 4 \/File "song.wav" \/Path ".*media\/sounds" \/NoConfirmation/);
  } finally {
    await w.close();
  }
  const e = await world([], (c, pool) => {
    if (c.startsWith("Import Sound Library")) pool.push({ no: 5, name: "song", size: "0B", dur: "0.00" });
  });
  try {
    const r = await importSound(e.bridge, undefined, { file: e.src, sound: 5, exclusive: true }, 400, e.env);
    assert.equal(r.isError, true);
    assert.match(String(r.result.summary), /EMPTY/);
  } finally {
    await e.close();
  }
});

test("cue start: Go+ Sound in the cue's Part 0, Off Sound in the OffCue through the alias", async () => {
  const calls: any[] = [];
  const invoke = async (name: string, args: any): Promise<InvokeResult> => {
    calls.push(args);
    return { result: { value: args.value }, isError: false, text: "" };
  };
  const r = await placeCueStart(invoke, 3, 5, 1);
  assert.equal(r.ok, true);
  assert.deepEqual(calls.map((c) => [c.ref, c.value]), [["Sequence 5 Cue 1 Part 0", "Go+ Sound 3"], ["Sequence 5 OffCue Part 0", "Off Sound 3"]]);
});
