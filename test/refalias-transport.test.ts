import { test } from "node:test";
import assert from "node:assert/strict";
import { Gma3Bridge } from "../src/bridge.ts";
import { resolveRefAlias, isRefAlias } from "../src/refalias.ts";
import { commandWarnings, isPatchCommand, terminalFeedback } from "../src/transport.ts";
import { parseCliArgs } from "../src/cliargs.ts";
import { ToolRegistry } from "../src/registry.ts";
import { z } from "zod";
import { FakeBridge } from "./helpers/fake-bridge.ts";

async function bridgeWith(children: Record<string, Array<{ name: string; addr: string }>>) {
  const fake = new FakeBridge();
  const port = await fake.listen();
  fake.on("children", (args) => {
    const items = children[String(args.ref)];
    if (!items) throw new Error(`no object found for '${args.ref}'`);
    return { total: items.length, offset: 0, count: items.length, items };
  });
  const bridge = new Gma3Bridge({ host: "127.0.0.1", port, requestTimeoutMs: 400, connectTimeoutMs: 1000 });
  return { fake, bridge, close: async () => { bridge.close?.(); await fake.close(); } };
}

test("OffCue alias resolves through the sequence's children to a numeric address", async () => {
  const w = await bridgeWith({
    "Sequence 5": [{ name: "OffCue", addr: "14.14.1.6.5.1" }, { name: "CueZero", addr: "14.14.1.6.5.2" }, { name: "Intro", addr: "14.14.1.6.5.3" }],
    "14.14.1.6.5.1": [{ name: "Part 0", addr: "14.14.1.6.5.1.1" }],
  });
  try {
    assert.equal(isRefAlias("Sequence 5 OffCue Part 0"), true);
    assert.equal(await resolveRefAlias(w.bridge, "Sequence 5 OffCue"), "14.14.1.6.5.1");
    assert.equal(await resolveRefAlias(w.bridge, "sequence 5 offcue part 0"), "14.14.1.6.5.1.1");
    assert.equal(await resolveRefAlias(w.bridge, "Sequence 5 CueZero"), "14.14.1.6.5.2");
    assert.equal(await resolveRefAlias(w.bridge, "Sequence 5 Cue 3"), "Sequence 5 Cue 3");
    await assert.rejects(resolveRefAlias(w.bridge, "Sequence 5 OffCue Part 2"), /no Part 2/);
    await assert.rejects(resolveRefAlias(w.bridge, "14.14.1.6.5.0", { forWrite: true }), /not the OffCue/);
    assert.equal(await resolveRefAlias(w.bridge, "14.14.1.6.5.0"), "14.14.1.6.5.0", "reads are not refused");
  } finally {
    await w.close();
  }
});

test("transport: patch commands are recognised; known bad commands carry warnings; terminal feedback", () => {
  for (const c of ["ChangeDestination Root", "Patch", "Delete Fixture 101", "Store Fixture 5", "Import Fixture 3 /File \"x\""]) assert.equal(isPatchCommand(c), true, c);
  for (const c of ["Go+ Sequence 1", "Copy Preset 21.6 At Preset 21.7", "Store Cue 2 /Merge", "Label Sequence 1 \"x\""]) assert.equal(isPatchCommand(c), false, c);
  assert.match(commandWarnings("Copy Preset 21.6 At Preset 21.7").join(), /INCOMPLETE/);
  assert.match(commandWarnings("Set Sequence 2 Cue 0 Part 0 Property \"Command\" \"x\"").join(), /not the OffCue/);
  assert.deepEqual(commandWarnings("Go+ Sequence 1"), []);
  assert.equal(terminalFeedback("OK").ok, true);
  assert.equal(terminalFeedback("Error #72: COMMAND NOT EXECUTED").ok, false);
});

test("CLI arguments: --json, --key value with JSON values, flags", () => {
  assert.deepEqual(parseCliArgs(["timecodes", "--json", '{"timecode":1}']), { tool: "timecodes", args: { timecode: 1 }, raw: false });
  const p = parseCliArgs(["store_cues", "--sequence", "5", "--sequence_name", "Intro TC", "--exclusive", "--cues", '[{"cue":1}]', "--raw"]);
  assert.deepEqual(p.args, { sequence: 5, sequence_name: "Intro TC", exclusive: true, cues: [{ cue: 1 }] });
  assert.equal(p.raw, true);
  assert.match(parseCliArgs(["x", "--json", "[1]"]).error!, /JSON object/);
  assert.match(parseCliArgs(["x", "oops"]).error!, /unexpected argument/);
});

test("registry: validates with the tool's schema and parses JSON results", async () => {
  const r = new ToolRegistry();
  r.add({ name: "t", inputSchema: { n: z.number() }, handler: async (a: any) => ({ content: [{ type: "text", text: JSON.stringify({ twice: a.n * 2 }) }] }) });
  assert.deepEqual((await r.call("t", { n: 2 })).result, { twice: 4 });
  const bad = await r.call("t", { n: "x" });
  assert.equal(bad.isError, true);
  await assert.rejects(r.call("nope", {}), /unknown tool/);
});
