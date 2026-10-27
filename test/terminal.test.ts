/**
 * gma3_terminal_command: splitting app_terminal `cmdline` output at the station's prompts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { splitAtPrompts } from "../src/tools/terminal.ts";

const E = "\x1b";

test("banner then prompt", () => {
  const r = splitAtPrompts(`Unconnected>${E}[94m\n :::: banner\n${E}[97m\nAdmin${E}[93m[Fixture]${E}[97m>`);
  assert.equal(r.prompts.length, 1);
  assert.deepEqual({ user: r.prompts[0].user, keyword: r.prompts[0].keyword }, { user: "Admin", keyword: "Fixture" });
});

test("output before the next prompt", () => {
  const r = splitAtPrompts(`LOCK NO NAME\r\n     1 (3)   Base Color\r\n\nAdmin${E}[93m[Sequence]${E}[97m>`);
  assert.equal(r.before.trim(), "LOCK NO NAME\n     1 (3)   Base Color");
  assert.equal(r.prompts[0].keyword, "Sequence");
  assert.equal(r.prompts[0].after, "");
});

test("no prompt yet", () => {
  assert.deepEqual(splitAtPrompts("partial out").prompts, []);
});
