/**
 * Scripts for the gma3 CLI: a JSON file with steps, each one tool call, run in order.
 *
 *   { "steps": [ { "tool": "store_look_preset", "args": { ... }, "name": "look intro" }, ... ], "continue_on_error": false }
 *   (or the bare list of steps)
 *
 * dry run (--dry-run): nothing is sent that changes the show. A tool with a preview argument runs with preview: true
 * (its plan and console commands come back); gma3_command prints the command it would send; any other tool is listed
 * as not run. A step's args may use "$prev.<path>" to take a value from the previous step's result.
 */
import { z } from "zod";
import type { InvokeResult, RegisteredTool } from "./registry.js";

export interface ScriptStep {
  tool: string;
  args?: Record<string, unknown>;
  name?: string;
}

export interface ScriptRunner {
  has(name: string): boolean;
  get(name: string): RegisteredTool | undefined;
  call(name: string, args: Record<string, unknown>): Promise<InvokeResult>;
}

export const toolName = (t: string) => (t.startsWith("gma3_") ? t : `gma3_${t}`);

export function parseScript(value: unknown): { steps: ScriptStep[]; continueOnError: boolean } {
  const raw = Array.isArray(value) ? { steps: value } : (value as { steps?: unknown; continue_on_error?: unknown });
  if (!raw || !Array.isArray(raw.steps) || raw.steps.length === 0) throw new Error('a script is {"steps": [{"tool": ..., "args": {...}}, ...]} or the list of steps');
  const steps = raw.steps.map((s, i) => {
    const st = s as ScriptStep;
    if (!st || typeof st.tool !== "string" || !st.tool) throw new Error(`steps[${i}].tool must be a tool name`);
    if (st.args !== undefined && (typeof st.args !== "object" || Array.isArray(st.args))) throw new Error(`steps[${i}].args must be an object`);
    return { tool: st.tool, args: st.args ?? {}, ...(st.name ? { name: st.name } : {}) };
  });
  return { steps, continueOnError: (raw as { continue_on_error?: unknown }).continue_on_error === true };
}

/** "$prev.a.b" -> the previous result's a.b; anything else unchanged (deep). */
export function substitute(v: unknown, prev: unknown): unknown {
  if (typeof v === "string" && v.startsWith("$prev.")) {
    return v.slice(6).split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), prev);
  }
  if (Array.isArray(v)) return v.map((x) => substitute(x, prev));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, substitute(x, prev)]));
  return v;
}

export function hasPreview(tool: RegisteredTool | undefined): boolean {
  const s = tool?.inputSchema;
  if (!s) return false;
  const shape = s instanceof z.ZodObject ? s.shape : (s as Record<string, unknown>);
  return typeof shape === "object" && shape !== null && "preview" in shape;
}

export interface StepReport {
  step: number;
  tool: string;
  name?: string;
  status: "ok" | "error" | "preview" | "would_send" | "not_run" | "skipped";
  result?: unknown;
}

export async function runScript(r: ScriptRunner, steps: ScriptStep[], o: { dryRun?: boolean; continueOnError?: boolean } = {}): Promise<{ ok: boolean; steps: StepReport[] }> {
  const out: StepReport[] = [];
  let prev: unknown;
  let failed = false;
  for (const [i, s] of steps.entries()) {
    const name = toolName(s.tool);
    const base = { step: i + 1, tool: name, ...(s.name ? { name: s.name } : {}) };
    if (failed && !o.continueOnError) {
      out.push({ ...base, status: "skipped" });
      continue;
    }
    if (!r.has(name)) {
      out.push({ ...base, status: "error", result: `unknown tool ${s.tool}` });
      failed = true;
      continue;
    }
    const args = substitute(s.args ?? {}, prev) as Record<string, unknown>;
    if (o.dryRun) {
      if (name === "gma3_command") out.push({ ...base, status: "would_send", result: { command: args.command, via: args.via ?? "auto" } });
      else if (hasPreview(r.get(name))) {
        const res = await r.call(name, { ...args, preview: true });
        prev = res.result;
        out.push({ ...base, status: res.isError ? "error" : "preview", result: res.result });
        if (res.isError) failed = true;
      } else out.push({ ...base, status: "not_run", result: "no preview: not run in a dry run" });
      continue;
    }
    const res = await r.call(name, args);
    prev = res.result;
    out.push({ ...base, status: res.isError ? "error" : "ok", result: res.result });
    if (res.isError) failed = true;
  }
  return { ok: !failed, steps: out };
}
