import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { hasPreview, parseScript, runScript, substitute } from "../src/cliscript.ts";
import { parseCliArgs } from "../src/cliargs.ts";
import { ToolRegistry } from "../src/registry.ts";

function registry() {
  const r = new ToolRegistry();
  const calls: Array<[string, any]> = [];
  const reply = (v: unknown, isError = false) => ({ content: [{ type: "text", text: JSON.stringify(v) }], ...(isError ? { isError } : {}) });
  r.add({ name: "gma3_store_view", inputSchema: { view: z.number(), preview: z.boolean().optional() }, handler: async (a: any) => (calls.push(["store_view", a]), reply({ outcome: a.preview ? "preview" : "succeeded", view: a.view })) });
  r.add({ name: "gma3_command", inputSchema: { command: z.string(), via: z.string().optional() }, handler: async (a: any) => (calls.push(["command", a]), reply({ feedback: "OK" })) });
  r.add({ name: "gma3_status", inputSchema: {}, handler: async () => (calls.push(["status", {}]), reply({ ok: true })) });
  r.add({ name: "gma3_fail", inputSchema: {}, handler: async () => reply({ outcome: "failed" }, true) });
  return { r, calls };
}

test("script parsing and $prev substitution", () => {
  assert.equal(parseScript([{ tool: "status" }]).steps.length, 1);
  assert.equal(parseScript({ steps: [{ tool: "status" }], continue_on_error: true }).continueOnError, true);
  assert.throws(() => parseScript({ steps: [] }), /steps/);
  assert.throws(() => parseScript([{ args: {} }]), /tool must be/);
  assert.deepEqual(substitute({ v: "$prev.view", l: ["$prev.x.y"] }, { view: 7, x: { y: 1 } }), { v: 7, l: [1] });
  assert.equal(parseCliArgs(["store_view", "--view", "3", "--dry-run"]).dryRun, true);
});

test("dry run: preview where the tool has it, commands printed, other tools not run", async () => {
  const { r, calls } = registry();
  assert.equal(hasPreview(r.get("gma3_store_view")), true);
  assert.equal(hasPreview(r.get("gma3_command")), false);
  const rep = await runScript(r, [{ tool: "store_view", args: { view: 3 } }, { tool: "command", args: { command: "Go+ Sequence 1" } }, { tool: "status" }], { dryRun: true });
  assert.deepEqual(rep.steps.map((s) => s.status), ["preview", "would_send", "not_run"]);
  assert.deepEqual(calls, [["store_view", { view: 3, preview: true }]], "only the preview ran");
});

test("run: steps in order, $prev, a failure skips the rest unless continue", async () => {
  const { r, calls } = registry();
  const rep = await runScript(r, [{ tool: "store_view", args: { view: 4 } }, { tool: "command", args: { command: "Assign View $prev", via: "bridge" } }, { tool: "fail" }, { tool: "status" }]);
  assert.equal(rep.ok, false);
  assert.deepEqual(rep.steps.map((s) => s.status), ["ok", "ok", "error", "skipped"]);
  const cont = await runScript(r, [{ tool: "fail" }, { tool: "status" }], { continueOnError: true });
  assert.deepEqual(cont.steps.map((s) => s.status), ["error", "ok"]);
  assert.equal(calls.filter((c) => c[0] === "status").length, 1);
});
