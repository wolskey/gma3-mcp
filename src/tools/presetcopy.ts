/**
 * gma3_copy_preset: a preset copied by its content instead of `Copy Preset`.
 *
 * On onPC 2.5.1 `Copy Preset 21.6 At Preset 21.7` lost parts of the subfixture data, and "At 21.7 Thru 21.10" copied
 * into a longer range than asked (live 2026-12-07). Here the source is read (preset.read: every fixture, attribute,
 * mode, step count and relative layer), its fixtures call the source preset in the Preview programmer and the result is
 * stored under the new number with gma3_store_preset's batch form (its own checks and read-back), then source and copy
 * are compared row by row: the same fixtures, attributes, step counts and mode.
 */
import { z } from "zod";
import type { Gma3Bridge } from "../bridge.js";
import type { Invoke, InvokeResult } from "../registry.js";
import { json, type RegisterTools } from "./context.js";

export interface PresetRow {
  fixture?: string | null;
  attribute?: string;
  mode?: string;
  stepCount?: number;
  hasRelative?: boolean;
  hasAbsolute?: boolean;
}

export interface PresetContent {
  name?: string;
  presetMode?: string;
  count?: number;
  truncated?: boolean;
  rows?: PresetRow[];
}

export function parsePresetRef(v: string): { pool: number; no: number } {
  const m = String(v).trim().match(/^(?:preset\s+)?(\d+)\.(\d+)$/i);
  if (!m) throw new Error(`a preset is "<pool>.<number>", got ${JSON.stringify(v)}`);
  return { pool: Number(m[1]), no: Number(m[2]) };
}

/** What a preset holds, as comparable keys: "fixture|attribute|steps|rel". */
export function contentKeys(c: PresetContent): string[] {
  return (c.rows ?? []).map((r) => `${r.fixture ?? "?"}|${r.attribute ?? "?"}|${r.stepCount ?? 1}|${r.hasRelative ? "rel" : ""}`).sort();
}

export function summarize(c: PresetContent) {
  const rows = c.rows ?? [];
  const fixtures = [...new Set(rows.map((r) => r.fixture).filter((f): f is string => !!f))];
  const attributes = [...new Set(rows.map((r) => r.attribute).filter((a): a is string => !!a))];
  return { rows: rows.length, fixtures: fixtures.length, attributes, phaser: rows.some((r) => (r.stepCount ?? 1) > 1), relative: rows.some((r) => r.hasRelative), mode: String(c.presetMode ?? "").toLowerCase() };
}

/** Rows of the source missing from the copy and rows the copy has in addition. */
export function compareContent(src: PresetContent, dst: PresetContent): { missing: string[]; extra: string[] } {
  const a = contentKeys(src);
  const b = contentKeys(dst);
  const count = (xs: string[]) => xs.reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map<string, number>());
  const ca = count(a);
  const cb = count(b);
  const missing: string[] = [];
  const extra: string[] = [];
  for (const [k, n] of ca) for (let i = 0; i < n - (cb.get(k) ?? 0); i++) missing.push(k);
  for (const [k, n] of cb) for (let i = 0; i < n - (ca.get(k) ?? 0); i++) extra.push(k);
  return { missing, extra };
}

const ok = (r: InvokeResult) => !r.isError && (typeof r.result !== "object" || r.result === null || !("outcome" in r.result) || r.result.outcome === "succeeded");

export interface CopyItem {
  source: string;
  target: string;
  name?: string;
}

export async function copyPresets(bridge: Gma3Bridge, invoke: Invoke, a: { copies: CopyItem[]; existing?: "refuse" | "overwrite"; exclusive?: boolean; preview?: boolean }, t: number): Promise<{ result: Record<string, unknown>; isError: boolean }> {
  const operation = "copy_preset";
  if (!a.preview && a.exclusive !== true) return { result: { operation, outcome: "failed", error: "exclusive must be true" }, isError: true };
  const items: Array<Record<string, unknown>> = [];
  let failed = 0;
  for (const c of a.copies) {
    const label = `${c.source} -> ${c.target}`;
    try {
      const s = parsePresetRef(c.source);
      const d = parsePresetRef(c.target);
      if (s.pool === d.pool && s.no === d.no) throw new Error("source and target are the same preset");
      const src = (await bridge.request("preset.read", { ref: `Preset ${s.pool}.${s.no}` }, t)) as PresetContent;
      if (src.truncated) throw new Error(`Preset ${c.source} has more rows than one read returns; not copied`);
      const sum = summarize(src);
      if (!sum.rows) throw new Error(`Preset ${c.source} is empty`);
      const fixtures = [...new Set((src.rows ?? []).map((r) => r.fixture).filter((f): f is string => !!f))];
      if (fixtures.length !== new Set((src.rows ?? []).map((r) => r.fixture)).size || sum.mode === "universal") {
        throw new Error(`Preset ${c.source} holds universal or fixture-less data (mode ${sum.mode}); copy it with the console`);
      }
      const layers = ["absolute", ...(sum.relative ? ["relative"] : []), ...(sum.phaser ? ["phaser"] : [])];
      const store = {
        presets: [{ preset: `${d.pool}.${d.no}`, name: c.name ?? `${src.name ?? "Preset"} copy`, existing: a.existing ?? "refuse", mode: sum.mode === "global" ? "global" : "selective", layers, looks: [{ fixtures, presets: [{ pool: s.pool, preset: s.no }] }] }],
        exclusive: true,
      };
      if (a.preview) {
        items.push({ copy: label, outcome: "preview", source: sum, plan: store });
        continue;
      }
      const r = await invoke("gma3_store_preset", store);
      if (!ok(r)) {
        failed++;
        items.push({ copy: label, outcome: "failed", source: sum, store: r.result });
        continue;
      }
      const dst = (await bridge.request("preset.read", { ref: `Preset ${d.pool}.${d.no}` }, t)) as PresetContent;
      const diff = compareContent(src, dst);
      const same = !diff.missing.length && !diff.extra.length && summarize(dst).mode === sum.mode;
      if (!same) failed++;
      items.push({ copy: label, outcome: same ? "succeeded" : "failed", source: sum, copy_content: summarize(dst), ...(same ? {} : { missing: diff.missing.slice(0, 20), extra: diff.extra.slice(0, 20), note: "the copy differs from the source (fixture|attribute|steps|relative)" }) });
    } catch (err) {
      failed++;
      items.push({ copy: label, outcome: "failed", error: (err as Error).message });
    }
  }
  const outcome = a.preview ? "preview" : failed === 0 ? "succeeded" : failed === a.copies.length ? "failed" : "partial";
  return { result: { operation, outcome, summary: a.preview ? `${a.copies.length} copy plan(s); nothing was stored` : `${a.copies.length - failed} of ${a.copies.length} preset(s) copied and compared row by row`, items }, isError: outcome === "failed" || outcome === "partial" };
}

export const registerPresetCopyTools: RegisterTools = (server, ctx) => {
  server.registerTool(
    "gma3_copy_preset",
    {
      title: "Copy presets by their content",
      description:
        "Copy presets without Copy Preset (which lost subfixture data on onPC 2.5.1 and copied ranges into more presets than asked): each source is read (every fixture, attribute, step count, relative layer and the mode), " +
        "called on its own fixtures in the Preview programmer and stored under the target with gma3_store_preset's batch form (checks and read-back; the operator's programmer is untouched), then source and copy are compared row by row " +
        "(fixture, attribute, steps, relative): a difference is a failure. Phaser presets keep their steps. Universal presets are refused. copies: one {source, target, name?} per preset (no ranges). preview: true reads and plans only. Requires exclusive: true.",
      inputSchema: {
        copies: z.array(z.object({ source: z.string().describe('"21.6"'), target: z.string().describe('"21.7"'), name: z.string().optional() })).min(1).max(50),
        existing: z.enum(["refuse", "overwrite"]).optional().describe("When the target exists (default refuse)"),
        exclusive: z.boolean().optional(),
        preview: z.boolean().optional(),
      },
    },
    async (args) => {
      if (!ctx.invoke) return { ...json({ error: "no tool registry" }), isError: true };
      const { result, isError } = await copyPresets(ctx.bridge, ctx.invoke, args, ctx.requestTimeoutMs);
      return { ...json(result), ...(isError ? { isError: true } : {}) };
    },
  );
};
