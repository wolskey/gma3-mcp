import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildSongShow, findSongMap, planAccents, planMainCues, planSongShow, timeOf, type SongMap } from "../src/tools/songshow.ts";
import type { InvokeResult } from "../src/registry.ts";

const MAP: SongMap = {
  source: { file: "Dobrze wiem.mp3", wav_for_ma3: "C:/cache/mix_44k16.wav", duration: 199.7 },
  grid: { bpm: 137, beat_period: 0.437953, meter: 4, first_downbeat: 0.004 },
  sections: [
    { id: 1, letter: "A", name: "intro 1", kind: "intro", start: 0 },
    { id: 2, letter: "B", name: "zwrotka 1", kind: "verse", start: 7.011 },
    { id: 3, letter: "C", name: "refren 1", kind: "chorus", start: 21.026 },
  ],
  accents: [
    { t: 6.5, rank: 3 },
    { t: 6.55, rank: 3 },
    { t: 10, rank: 2 },
    { t: 20.9, rank: 3 },
  ],
};

test("grid times: formula and bar list", () => {
  assert.equal(Math.round(timeOf(MAP.grid!, 5) * 1000) / 1000, 7.011);
  assert.equal(Math.round(timeOf(MAP.grid!, 1, 3) * 1000) / 1000, 0.88);
  assert.equal(timeOf({ meter: 4, bars: [{ bar: 1, t: 1 }, { bar: 2, t: 3 }] }, 1, 3), 2);
});

test("main cues from section_looks (name > letter > kind > default) and from explicit cues", () => {
  const cues = planMainCues(MAP, { section_looks: { "intro 1": "21.1", verse: "21.2", default: "21.9" }, fixtures: "Group 9", fade: 1 });
  assert.deepEqual(cues.map((c) => [c.cue, c.t, c.name, c.presets![0].preset, c.fade]), [[1, 0, "intro 1", 1, 1], [2, 7.011, "zwrotka 1", 2, 1], [3, 21.026, "refren 1", 9, 1]]);
  const explicit = planMainCues(MAP, { fixtures: "Group 9", cues: [{ section: "C", preset: "21.5", fade: 0.2 }, { bar: 1, preset: "21.4" }, { at: 3.5, preset: "21.6", name: "Rot 18.8" }] });
  assert.deepEqual(explicit.map((c) => [c.cue, c.t, c.name]), [[1, 0.004, "Cue 2"], [2, 3.5, "Rot 18 8"], [3, 21.026, "refren 1"]]);
  assert.throws(() => planMainCues(MAP, { fixtures: "Group 9", cues: [{ section: "drop 9", preset: "21.1" }] }), /no section/);
  assert.throws(() => planMainCues(MAP, { section_looks: { "intro 1": "21.1" }, fixtures: "G" }), /has no look/);
});

test("accents: Goto/Off pairs, the Off pulled before the next accent", () => {
  assert.deepEqual(planAccents([6.55, 6.5, 20.9], 0.12), [
    { at: 6.5, action: "goto", cue: 1 },
    { at: 6.54, action: "off" },
    { at: 6.55, action: "goto", cue: 1 },
    { at: 6.67, action: "off" },
    { at: 20.9, action: "goto", cue: 1 },
    { at: 21.02, action: "off" },
  ]);
});

test("plan: sound import, main cues (tracking off, OWO off), accents High + OffCue fade, timecode internal, sound track last", () => {
  const plan = planSongShow(MAP, {
    timecode: 2, timecode_name: "Dobrze wiem", sequence: { number: 3, name: "Dobrze wiem TC" }, fixtures: "Group 9", fade: 0.5,
    section_looks: { default: "21.41" },
    accents: { sequence: { number: 4, name: "DW akcenty" }, preset: "21.4" },
    sound: { sound: 3 },
  });
  assert.deepEqual(plan.calls.map((c) => c.tool), ["gma3_import_sound", "gma3_store_cues", "gma3_store_cues", "gma3_set_property", "gma3_build_timecode", "gma3_command", "gma3_command"]);
  assert.equal(plan.calls[0].args.file, "C:/cache/mix_44k16.wav");
  assert.deepEqual(plan.calls[1].args.sequence_settings, { tracking: false, off_when_overridden: false });
  assert.deepEqual((plan.calls[1].args.cues as any[])[0], { cue: 1, name: "intro 1", fade: 0.5, fixtures: "Group 9", presets: [{ pool: 21, preset: 41 }] });
  assert.deepEqual(plan.calls[2].args.sequence_settings, { priority: "high", tracking: false });
  assert.deepEqual(plan.calls[3].args, { ref: "Sequence 4 OffCue Part 0", property: "CueInFade", value: "0.3" });
  const tc = plan.calls[4].args as any;
  assert.deepEqual(tc.settings, { tc_slot: "internal" });
  assert.equal(tc.tracks[1].events.length, 6, "3 rank-3 accents -> 3 goto + 3 off");
  assert.deepEqual(plan.calls.slice(5).map((c) => c.args.command), ["Store Timecode 2.1.3 /NoConfirmation", "Assign Sound 3 At Timecode 2.1.3"]);
});

test("plan: cue_command starts the music with an empty cue 1 at 0:00 and stops it in the OffCue", () => {
  const plan = planSongShow({ ...MAP, sections: MAP.sections!.slice(1) }, { timecode: 2, sequence: { number: 3 }, fixtures: "Group 9", section_looks: { default: "21.41" }, sound: { sound: 3, import: false, mode: "cue_command" } });
  assert.deepEqual(plan.cues[0], { cue: 1, t: 0, name: "Start", fade: 0, command: "Go+ Sound 3" });
  assert.equal(plan.cues[1].cue, 2);
  assert.deepEqual(plan.calls.map((c) => c.tool), ["gma3_store_cues", "gma3_set_property", "gma3_build_timecode"]);
  assert.equal(plan.calls[1].args.value, "Off Sound 3");
  assert.deepEqual((plan.calls[0].args.cues as any[])[0], { cue: 1, name: "Start", fade: 0, command: "Go+ Sound 3" });
});

test("build: steps run in order and a failed step stops the rest", async () => {
  const calls: string[] = [];
  const invoke = async (name: string): Promise<InvokeResult> => {
    calls.push(name);
    return name === "gma3_build_timecode" ? { result: { outcome: "failed", summary: "playing" }, isError: true, text: "" } : { result: { outcome: "succeeded" }, isError: false, text: "" };
  };
  const r = await buildSongShow(invoke, { song_map: MAP, timecode: 2, sequence: { number: 3 }, fixtures: "Group 9", section_looks: { default: "21.41" }, sound: { sound: 3 }, exclusive: true });
  assert.equal(r.isError, true);
  assert.equal(r.result.outcome, "partial");
  assert.deepEqual(calls, ["gma3_import_sound", "gma3_store_cues", "gma3_build_timecode"]);
  const pv = await buildSongShow(invoke, { song_map: MAP, timecode: 2, sequence: { number: 3 }, fixtures: "Group 9", section_looks: { default: "21.41" }, preview: true });
  assert.equal(pv.result.outcome, "preview");
  assert.equal(calls.length, 3, "preview sends nothing");
});

test("song maps are found in the songmap cache by a fragment of the name", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "songmap-"));
  try {
    for (const [d, file] of [["Dobrze_wiem_bde6", "Dobrze wiem.mp3"], ["Alfons___Ganjaman_7c3", "Alfons - Ganjaman.mp3"]]) {
      fs.mkdirSync(path.join(dir, d));
      fs.writeFileSync(path.join(dir, d, "song_map.json"), JSON.stringify({ ...MAP, source: { file } }));
    }
    assert.equal(findSongMap("dobrze wiem", dir).map.source?.file, "Dobrze wiem.mp3");
    assert.equal(findSongMap("GANJAMAN", dir).map.source?.file, "Alfons - Ganjaman.mp3");
    assert.throws(() => findSongMap("kombi", dir), /no analysed song/);
    assert.throws(() => findSongMap("m", dir), /matches 2 songs/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
