import { test } from "node:test";
import assert from "node:assert/strict";
import { Gma3Bridge } from "../src/bridge.ts";
import { RAW_PER_SECOND, annotate, planShift, shiftTimecode, type TcRead } from "../src/tools/tcshift.ts";
import { FakeBridge } from "./helpers/fake-bridge.ts";

const ev = (track: number, index: number, t: number, token: string, cue?: string) => ({ group: 1, track, range: 1, subtrack: 1, index, raw: Math.round(t * RAW_PER_SECOND), token, cue: cue ? { name: cue } : null });
const READ: TcRead = {
  addr: "14.14.1.15.9",
  tracks: [{ group: 1, track: 1, target: { no: 20, class: "Sequence" } }, { group: 1, track: 2, target: { no: 21, class: "Sequence" } }],
  events: [ev(1, 1, 0, "Goto", "intro"), ev(1, 2, 7.011, "Goto", "verse"), ev(2, 1, 7.0, "Goto", "Flash"), ev(2, 2, 7.12, "Off")],
};

test("shift plan: window, sequences, addresses; a move before 0 is refused; crossings are counted", () => {
  const all = planShift(READ, { offset_ms: 100 });
  assert.equal(all.items.length, 4);
  assert.equal(all.items[1].ref, "14.14.1.15.9.1.1.1.1.2");
  assert.equal(all.items[1].after, 7.111);
  const seq = planShift(READ, { offset_ms: -40, sequences: [20], from: 5 });
  assert.deepEqual(seq.items.map((i) => [i.cue, i.before, i.after]), [["verse", 7.011, 6.971]]);
  assert.equal(seq.crossings, 1, "verse now passes the flash at 7.0");
  assert.throws(() => planShift(READ, { offset_ms: -10 }), /before 0/);
});

test("annotated lines carry the section, sequence and cue", () => {
  const lines = annotate(READ, { sections: [{ name: "intro 1", start: 0 }, { name: "verse 1", start: 7.01 }] }).map((e) => e.line);
  assert.deepEqual(lines, ["0.000 s – intro 1 – seq 20 goto intro", "7.000 s – intro 1 – seq 21 goto Flash", "7.011 s – verse 1 – seq 20 goto verse", "7.120 s – verse 1 – seq 21 off"]);
});

test("shift: RawTime written per event and read back; playing refused", async () => {
  const fake = new FakeBridge();
  const port = await fake.listen();
  let playing = false;
  fake.on("timecode.read", () => ({ ...READ, playing }));
  fake.on("set", (args) => ({ value: args.value }));
  const bridge = new Gma3Bridge({ host: "127.0.0.1", port, requestTimeoutMs: 400, connectTimeoutMs: 1000 });
  try {
    const r = await shiftTimecode(bridge, { timecode: 9, offset_ms: 250, exclusive: true }, 400);
    assert.equal(r.isError, false, JSON.stringify(r.result));
    const sets = fake.requests.filter((q) => q.op === "set");
    assert.equal(sets.length, 4);
    assert.deepEqual(sets[0].args, { ref: "14.14.1.15.9.1.1.1.1.1", property: "RawTime", value: String(Math.round(0.25 * RAW_PER_SECOND)) });
    playing = true;
    const p = await shiftTimecode(bridge, { timecode: 9, offset_ms: 250, exclusive: true }, 400);
    assert.match(String(p.result.error), /playing/);
  } finally {
    bridge.close();
    await fake.close();
  }
});
