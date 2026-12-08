import { test } from "node:test";
import assert from "node:assert/strict";
import { blockPhase, fxSteps, planAccentEvents, planAccentTrack, planTempoEffect } from "../src/tools/tempofx.ts";
import type { SongMap } from "../src/tools/songshow.ts";

const MAP: SongMap = {
  grid: { bpm: 120, beat_period: 0.5, meter: 4, first_downbeat: 0 },
  sections: [{ name: "intro 1", kind: "intro", start: 0 }, { name: "drop 1", kind: "drop", start: 10 }],
  accents: [{ t: 2, rank: 3 }, { t: 2.05, rank: 3 }, { t: 5, rank: 2 }, { t: 10.2, rank: 3 }, { t: 12, rank: 3 }],
};

test("block phases and effect steps add up to the cycle", () => {
  assert.deepEqual(blockPhase(5), { from: 0, to: 288 });
  assert.throws(() => blockPhase(1), />= 2/);
  const sum = (st: any[]) => st.reduce((n, s) => n + s.width, 0);
  assert.equal(sum(fxSteps("wave", { beats: 4, max: 100, floor: 60 })), 400);
  assert.equal(sum(fxSteps("pulse", { beats: 1, max: 100, floor: 0 })), 100);
  const strobe = fxSteps("strobe", { beats: 1, max: 100, floor: 0, per_beat: 4 });
  assert.equal(strobe.length, 8);
  assert.equal(Math.round(sum(strobe)), 100);
  assert.throws(() => fxSteps("strobe", { beats: 4, max: 100, floor: 0, per_beat: 4 }), /16 steps/);
});

test("tempo effect plan: BPM from the song map, measure = beats, block phase", () => {
  const p = planTempoEffect({ preset: "21.80", kind: "wave", song: "x", group: 3, blocks: 5, floor: 60 }, MAP) as any;
  assert.deepEqual(p.phaser, { speed_bpm: 120, measure: 4, phase: { from: 0, to: 288 } });
  assert.equal(p.exclusive, true);
  assert.throws(() => planTempoEffect({ preset: "21.80", kind: "pulse", fixtures: [1] }, undefined), /no tempo/);
});

test("accents: flashes with hold, strobe on drops for a beat, flashes inside the strobe dropped, Off before the next Goto", () => {
  const { events, flashes, drops } = planAccentEvents(MAP, { strobe: true, hold: 0.12, strobe_beats: 1 });
  assert.equal(drops, 1);
  assert.equal(flashes, 3, "10.2 is inside the strobe 10.0-10.5");
  assert.deepEqual(events, [
    { at: 2, action: "goto", cue: 1 }, { at: 2.04, action: "off" }, { at: 2.05, action: "goto", cue: 1 }, { at: 2.17, action: "off" },
    { at: 10, action: "goto", cue: 2 }, { at: 10.5, action: "off" }, { at: 12, action: "goto", cue: 1 }, { at: 12.12, action: "off" },
  ]);
  const plan = planAccentTrack({ song: "x", timecode: 9, sequence: { number: 22 }, main_sequence: 20, fixtures: "Group 9", flash_preset: "21.4", strobe_preset: "21.31", exclusive: true }, MAP);
  assert.deepEqual(plan.calls.map((c) => c.tool), ["gma3_store_cues", "gma3_set_property", "gma3_configure_sequence", "gma3_build_timecode"]);
  assert.equal((plan.calls[3].args as any).mode, "append");
  assert.deepEqual((plan.calls[0].args as any).sequence_settings, { priority: "high", tracking: false });
});
