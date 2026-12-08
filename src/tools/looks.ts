/**
 * gma3_store_look_preset: one "look" preset over many groups in one call (live 2026-12-07: every look of a song as
 * preset 21.n on all 123 pixels, cue = one look).
 *
 * gma3_store_preset's batch form takes only explicit subfixture ids in a look (no "Group n", no parent FID): the
 * caller had to paste 123 ids. Here each part names targets as "Group n", a fixture or a parent subfixture ("101",
 * "101.2") or ids/ranges, and the server expands them before the store:
 *   - "Group n": the group's members as stored (group.read, bridge 0.21.0);
 *   - expand "leaves" (default): every member or fixture down to its deepest subfixtures (cells), because values on a
 *     parent do not reach the cells' virtual dimmers and colours (pixel bars, cells of a multi-part fixture);
 *   - expand "none": the members/ids as given.
 * The store itself is gma3_store_preset's batch form (built in Preview, every look checked, stored, read back), then
 * every phaser is gma3_build_phaser with existing "merge" on the same preset (built in Preview, checked per fixture,
 * step and layer, read back). Each step reports with that tool's own result; a failed store stops the phasers.
 *
 * Copy Preset is not used for variants: on onPC 2.5.1 it lost parts of the subfixture data (live 2026-12-07).
 */
import { z } from "zod";
import type { Gma3Bridge } from "../bridge.js";
import type { Invoke, InvokeResult } from "../registry.js";
import { json, type RegisterTools } from "./context.js";
import { expandFixtures } from "./groups.js";
import { loadJson, resolveColor, styleProblems, validatePalette, type LookDef, type Palette, type Rgbw } from "./palette.js";

/** Most ids one look preset may cover (the look's selection is split into commands of a bounded length). */
export const MAX_LOOK_IDS = 2048;
const MAX_DEPTH = 6;

export type ExpandMode = "leaves" | "none";

export interface Expansion {
  target: string;
  ids: string[];
}

interface ChildItem {
  name?: string;
  class?: string;
  addr?: string;
  fields?: Record<string, unknown>;
}

interface GroupItem {
  fixture?: string | null;
  path?: string | null;
  fid?: number | null;
  addr?: string | null;
  unreadable?: boolean;
}

async function subfixtures(bridge: Gma3Bridge, ref: string, t: number): Promise<ChildItem[]> {
  const res = (await bridge.request("children", { ref, fields: ["No"], limit: 2000 }, t)) as { items?: ChildItem[] };
  return (res.items ?? []).filter((c) => /subfixture/i.test(String(c.class ?? "")));
}

/**
 * A (sub)fixture down to its deepest subfixtures: [id] when it has none. Children are listed by "Fixture <id>": the
 * numeric address of a fixture (14.9.7.1.2.101.1) is not resolvable (live 2026-12-08). A child's No reads "5 (8)" when
 * it has 8 subfixtures of its own and "1" when it has none, so a leaf costs no further request.
 */
async function leavesOf(bridge: Gma3Bridge, id: string, t: number, depth = 0): Promise<string[]> {
  if (depth >= MAX_DEPTH) return [id];
  const kids = await subfixtures(bridge, `Fixture ${id}`, t);
  if (!kids.length) return [id];
  const out: string[] = [];
  for (const k of kids) {
    const m = String(k.fields?.No ?? "").trim().match(/^(\d+)(?:\s*\((\d+)\))?$/);
    if (!m) throw new Error(`a subfixture of ${id} has no readable number (No ${JSON.stringify(k.fields?.No)})`);
    const child = `${id}.${m[1]}`;
    out.push(...(m[2] && Number(m[2]) > 0 ? await leavesOf(bridge, child, t, depth + 1) : [child]));
    if (out.length > MAX_LOOK_IDS) break;
  }
  return out;
}

const GROUP = /^\s*group\s+(\d+)\s*$/i;
const FIXTURE_WORD = /^\s*fixture\s+/i;

/** Expand one target into (sub)fixture ids. */
export async function expandTarget(bridge: Gma3Bridge, target: string | number, mode: ExpandMode, t: number): Promise<Expansion> {
  const label = String(target).trim();
  const g = label.match(GROUP);
  if (g) {
    const res = (await bridge.request("group.read", { ref: `Group ${g[1]}` }, t)) as { items?: GroupItem[]; unreadable?: number; truncated?: boolean; count?: number };
    if (res.truncated) throw new Error(`Group ${g[1]} has more members than the bridge lists in one read`);
    const items = res.items ?? [];
    if (!items.length) throw new Error(`Group ${g[1]} is empty`);
    if (items.some((i) => i.unreadable)) throw new Error(`${res.unreadable ?? "some"} member(s) of Group ${g[1]} could not be read`);
    const ids: string[] = [];
    for (const it of items) {
      const id = String(it.path ?? it.fixture ?? it.fid ?? "").trim();
      if (!id) throw new Error(`a member of Group ${g[1]} has no fixture id (address ${it.addr ?? "?"})`);
      ids.push(...(mode === "leaves" ? await leavesOf(bridge, id, t) : [id]));
    }
    return { target: label, ids };
  }
  // "101.2.1 Thru 13" (the console's own short form: the end names the last part only) is "101.2.1 Thru 101.2.13".
  const plain = label.replace(FIXTURE_WORD, "").replace(/^(\d+(?:\.\d+)*\.)(\d+)\s+thru\s+(\d+)$/i, "$1$2 Thru $1$3");
  const listed = expandFixtures("target", plain);
  if (mode === "none") return { target: label, ids: listed };
  const ids: string[] = [];
  for (const id of listed) ids.push(...(await leavesOf(bridge, id, t)));
  return { target: label, ids };
}

/** Expand every target of a part, in order, without duplicates. */
export async function expandTargets(bridge: Gma3Bridge, targets: Array<string | number>, mode: ExpandMode, t: number): Promise<{ ids: string[]; expansions: Array<{ target: string; count: number }> }> {
  const seen = new Set<string>();
  const ids: string[] = [];
  const expansions: Array<{ target: string; count: number }> = [];
  for (const target of targets) {
    const e = await expandTarget(bridge, target, mode, t);
    expansions.push({ target: e.target, count: e.ids.length });
    for (const id of e.ids) if (!seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  if (ids.length > MAX_LOOK_IDS) throw new Error(`the targets expand to ${ids.length} ids; at most ${MAX_LOOK_IDS} per part`);
  return { ids, expansions };
}

/** A colour as ColorRGB values (percent). */
export function colorValues(c: Rgbw | undefined): Array<{ attribute: string; value: number }> {
  if (!c) return [];
  const out: Array<{ attribute: string; value: number }> = [];
  const map: Array<[keyof Rgbw, string]> = [["red", "ColorRGB_R"], ["green", "ColorRGB_G"], ["blue", "ColorRGB_B"], ["white", "ColorRGB_W"]];
  for (const [k, attr] of map) {
    const v = c[k];
    if (v === undefined) continue;
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 100) throw new Error(`color.${k} must be 0..100 percent`);
    out.push({ attribute: attr, value: v });
  }
  return out;
}

const valueSchema = z.object({ attribute: z.string(), value: z.number(), unit: z.enum(["percent", "percent_fine", "physical", "natural", "decimal8", "decimal16", "decimal24"]).optional() });
const presetRef = z.object({ pool: z.number(), preset: z.union([z.number(), z.string()]) });
const colorSchema = z.object({ red: z.number().optional(), green: z.number().optional(), blue: z.number().optional(), white: z.number().optional() });
const targetsSchema = z.array(z.union([z.string(), z.number()])).min(1).describe('Targets: "Group 9", a fixture "101", a parent subfixture "101.2", ids or "a Thru b" ranges');

export const lookPartSchema = z.object({
  targets: targetsSchema,
  intensity: z.number().min(0).max(100).optional().describe("Dimmer 0..100 percent"),
  color: z.union([colorSchema, z.string()]).optional().describe("ColorRGB_R/G/B/W in percent, or a colour name from the palette"),
  values: z.array(valueSchema).optional().describe("More attribute values"),
  presets: z.array(presetRef).optional().describe("Presets applied first (At Preset), stored as values"),
});

export const lookPhaserSchema = z
  .object({
    targets: targetsSchema.optional(),
    group: z.number().optional().describe("A stored group instead of targets: its grid decides the phase order (blocks)"),
  })
  .passthrough()
  .describe("A gma3_build_phaser effect (steps or template, phaser, unit, mirror) merged into the same preset");

export interface LookPresetArgs {
  preset: string;
  palette?: Palette | string;
  style?: "check" | "enforce" | "off";
  name?: string;
  existing?: "refuse" | "merge" | "overwrite";
  mode?: "selective" | "global";
  expand?: ExpandMode;
  parts?: Array<z.infer<typeof lookPartSchema>>;
  phasers?: Array<Record<string, unknown>>;
  exclusive?: boolean;
  preview?: boolean;
  detail?: boolean;
}

const ok = (r: InvokeResult) => !r.isError && (typeof r.result !== "object" || r.result === null || !("outcome" in r.result) || r.result.outcome === "succeeded");

export async function storeLookPreset(bridge: Gma3Bridge, invoke: Invoke, a: LookPresetArgs, t: number): Promise<{ result: Record<string, unknown>; isError: boolean }> {
  const operation = "store_look_preset";
  const parts = a.parts ?? [];
  const phasers = a.phasers ?? [];
  if (!parts.length && !phasers.length) return { result: { operation, outcome: "failed", error: "give parts and/or phasers" }, isError: true };
  if (!a.preview && a.exclusive !== true) return { result: { operation, outcome: "failed", error: "exclusive must be true: the preset is built in the console's Preview environment and nobody else may use the console meanwhile" }, isError: true };
  const mode = a.expand ?? "leaves";
  let palette: Palette | undefined;
  let style: string[] = [];
  try {
    palette = loadJson<Palette>(a.palette ?? process.env.GMA3_PALETTE, "palette");
    if (palette) validatePalette(palette);
    for (const [i, p] of parts.entries()) if (typeof p.color === "string") p.color = resolveColor(p.color, palette, `parts[${i}]`);
    if (a.style !== "off") style = styleProblems({ parts: parts as LookDef["parts"], phasers }, palette, `Preset ${a.preset}`);
  } catch (err) {
    return { result: { operation, outcome: "failed", error: (err as Error).message }, isError: true };
  }
  if (a.style === "enforce" && style.length) return { result: { operation, outcome: "failed", error: "style check failed; nothing was stored", style }, isError: true };
  const expansion: Array<Record<string, unknown>> = [];
  const looks: Array<Record<string, unknown>> = [];
  try {
    for (const [i, p] of parts.entries()) {
      const { ids, expansions } = await expandTargets(bridge, p.targets, mode, t);
      expansion.push({ part: i, ids: ids.length, targets: expansions });
      const values = [...colorValues(p.color as Rgbw | undefined), ...(p.values ?? [])];
      looks.push({ fixtures: ids, ...(p.intensity !== undefined ? { intensity: p.intensity } : {}), ...(values.length ? { values } : {}), ...(p.presets?.length ? { presets: p.presets } : {}) });
    }
  } catch (err) {
    return { result: { operation, outcome: "failed", error: `the targets could not be expanded, nothing was stored: ${(err as Error).message}`, expansion }, isError: true };
  }
  const phaserCalls: Array<Record<string, unknown>> = [];
  try {
    for (const [i, ph] of phasers.entries()) {
      const { targets, group, ...effect } = ph as { targets?: Array<string | number>; group?: number } & Record<string, unknown>;
      const given = [targets, group, effect.fixtures].filter((x) => x !== undefined).length;
      if (given !== 1) throw new Error(`phasers[${i}]: give exactly one of targets, group or fixtures`);
      let fixtures: string[] | undefined;
      if (targets) {
        const ex = await expandTargets(bridge, targets, mode, t);
        fixtures = ex.ids;
        expansion.push({ phaser: i, ids: ex.ids.length, targets: ex.expansions });
      }
      const first = !parts.length && i === 0;
      phaserCalls.push({ ...effect, preset: a.preset, ...(fixtures ? { fixtures } : group !== undefined ? { group } : {}), existing: first ? (a.existing ?? "refuse") : "merge", ...(first && a.name ? { name: a.name } : {}), ...(a.mode ? { mode: a.mode } : {}) });
    }
  } catch (err) {
    return { result: { operation, outcome: "failed", error: `the phasers could not be planned, nothing was stored: ${(err as Error).message}`, expansion }, isError: true };
  }
  const storeCall = parts.length
    ? { presets: [{ preset: a.preset, ...(a.name ? { name: a.name } : {}), existing: a.existing ?? "refuse", mode: a.mode ?? "selective", looks }], exclusive: true, ...(a.detail ? { detail: true } : {}) }
    : undefined;
  if (a.preview) {
    return { result: { operation, outcome: "preview", ...(style.length ? { style } : {}), expansion, plan: { ...(storeCall ? { gma3_store_preset: storeCall } : {}), gma3_build_phaser: phaserCalls.map((c) => ({ ...c, exclusive: true })) } }, isError: false };
  }
  const steps: Array<Record<string, unknown>> = [];
  if (storeCall) {
    const r = await invoke("gma3_store_preset", storeCall);
    steps.push({ tool: "gma3_store_preset", ok: ok(r), result: r.result });
    if (!ok(r)) return { result: { operation, outcome: "failed", summary: `Preset ${a.preset} was not stored; the phasers were not built`, expansion, steps }, isError: true };
  }
  for (const c of phaserCalls) {
    const r = await invoke("gma3_build_phaser", { ...c, exclusive: true });
    steps.push({ tool: "gma3_build_phaser", ok: ok(r), result: r.result });
    if (!ok(r)) return { result: { operation, outcome: steps.length > 1 ? "partial" : "failed", summary: `a phaser of Preset ${a.preset} failed; the steps before it stay`, expansion, steps }, isError: true };
  }
  return { result: { operation, outcome: "succeeded", summary: `Preset ${a.preset}: ${looks.length} part(s) and ${phaserCalls.length} phaser(s) stored and read back`, ...(style.length ? { style } : {}), expansion, steps }, isError: false };
}

export const registerLookTools: RegisterTools = (server, ctx) => {
  server.registerTool(
    "gma3_store_look_preset",
    {
      title: "Store a look preset over many groups",
      description:
        "Store one preset (typically an All preset 21.n) that holds a whole look: per part, targets (\"Group 9\", a fixture \"101\", a parent subfixture \"101.2\", ids or ranges) with intensity, color {red, green, blue, white} (ColorRGB_*), values and/or presets; " +
        "phasers (gma3_build_phaser effects with targets or a group) are merged into the same preset in the same call. " +
        "Groups and parents are expanded on the server: expand \"leaves\" (default) to the deepest subfixtures (cells), because values on a parent do not reach its cells' virtual dimmers and colours; \"none\" keeps the members/ids as given. " +
        "The store is gma3_store_preset's batch form (built in Preview, the operator's programmer untouched, every look checked, read back) and every phaser is gma3_build_phaser with existing \"merge\" (checked per fixture, step and layer); the result has each step's own result. A failed store stops the phasers. " +
        "Parts must give values the targeted cells have (halo cells without colour: give them a part of their own). preview: true expands the targets and returns the planned tool calls only. Requires exclusive: true. " +
        "Do not make variants with Copy Preset (incomplete copies on onPC 2.5.1): store each look from its content.",
      inputSchema: {
        preset: z.string().describe('Target "<pool>.<number>", e.g. "21.5"'),
        name: z.string().optional(),
        existing: z.enum(["refuse", "merge", "overwrite"]).optional().describe("When the preset exists (default refuse)"),
        mode: z.enum(["selective", "global"]).optional().describe("Preset mode (default selective)"),
        expand: z.enum(["leaves", "none"]).optional().describe("leaves (default): down to the deepest subfixtures; none: as given"),
        palette: z.union([z.string(), z.record(z.string(), z.any())]).optional().describe("Palette file or object for colour names (default GMA3_PALETTE; see gma3_palette)"),
        style: z.enum(["check", "enforce", "off"]).optional().describe("Palette style check: check (default, problems reported), enforce (refused), off"),
        parts: z.array(lookPartSchema).max(16).optional().describe("Up to 16 parts, applied in order (a later part wins on shared cells)"),
        phasers: z.array(lookPhaserSchema).max(8).optional(),
        exclusive: z.boolean().optional(),
        preview: z.boolean().optional(),
        detail: z.boolean().optional(),
      },
    },
    async (args) => {
      if (!ctx.invoke) return { ...json({ error: "this server has no tool registry (ctx.invoke)" }), isError: true };
      try {
        const { result, isError } = await storeLookPreset(ctx.bridge, ctx.invoke, args as LookPresetArgs, ctx.requestTimeoutMs);
        return { ...json(result), ...(isError ? { isError: true } : {}) };
      } catch (err) {
        return { ...json({ operation: "store_look_preset", outcome: "failed", error: (err as Error).message }), isError: true };
      }
    },
  );
};
