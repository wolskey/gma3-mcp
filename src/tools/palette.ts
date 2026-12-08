/**
 * Colour palettes and the look library (fork additions).
 *
 * A palette is one family of colours for a show, kept in a JSON file (or given inline):
 *   { "name": "Warm magenta", "colors": { "magenta": {"red":100,"blue":70}, "violet": {...} },
 *     "style": { "max_hue_spread": 60, "max_color_phase": 180 } }
 * Looks name colours from it ("color": "magenta"); the style check refuses a rainbow (the hues of one look spread
 * wider than max_hue_spread degrees) and large phase offsets on colour phasers (more than max_color_phase degrees
 * across the fixtures), the operator's rule: one colour family, small phase shifts.
 *
 * A look library is a JSON file of named looks ("intro", "hook", "breakdown" -> parts per group: intensity, colour,
 * values; phasers), saved from one show and applied as presets in another: targets can be remapped
 * ("Group 3" -> "Group 12") and colours come from the library's palette or another one.
 */
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { Invoke, InvokeResult } from "../registry.js";
import { json, type RegisterTools } from "./context.js";

export interface Rgbw {
  red?: number;
  green?: number;
  blue?: number;
  white?: number;
}

export interface Palette {
  name?: string;
  colors: Record<string, Rgbw>;
  style?: { max_hue_spread?: number; max_color_phase?: number };
}

export interface LookDef {
  parts?: Array<{ targets: Array<string | number>; intensity?: number; color?: Rgbw | string; values?: Array<{ attribute: string; value: number; unit?: string }>; presets?: Array<{ pool: number; preset: number | string }> }>;
  phasers?: Array<Record<string, unknown>>;
  note?: string;
}

export interface LookLibrary {
  name?: string;
  palette?: Palette | string;
  looks: Record<string, LookDef>;
}

export function loadJson<T>(v: T | string | undefined, what: string): T | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "string") return v;
  if (!fs.existsSync(v)) throw new Error(`${what} file ${v} does not exist`);
  return JSON.parse(fs.readFileSync(v, "utf8")) as T;
}

export function savePalette(file: string, p: Palette): void {
  validatePalette(p);
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(p, null, 2) + "\n", "utf8");
}

export function validatePalette(p: Palette): void {
  if (!p || typeof p !== "object" || !p.colors || typeof p.colors !== "object" || !Object.keys(p.colors).length) throw new Error("a palette needs colors: {name: {red, green, blue, white?}}");
  for (const [n, c] of Object.entries(p.colors)) for (const k of ["red", "green", "blue", "white"] as const) {
    const v = c[k];
    if (v !== undefined && (typeof v !== "number" || v < 0 || v > 100)) throw new Error(`palette color ${n}.${k} must be 0..100 percent`);
  }
}

/** Hue in degrees of an RGB colour (percent), or undefined for white/grey/black (no hue to compare). */
export function hueOf(c: Rgbw): number | undefined {
  const r = (c.red ?? 0) / 100;
  const g = (c.green ?? 0) / 100;
  const b = (c.blue ?? 0) / 100;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max === 0 || (max - min) / max < 0.25) return undefined;
  const d = max - min;
  let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h *= 60;
  return h < 0 ? h + 360 : h;
}

/** The smallest arc that holds every hue (degrees): 0 for one colour, up to 360 for a rainbow. */
export function hueSpread(hues: number[]): number {
  if (hues.length < 2) return 0;
  const s = [...hues].sort((a, b) => a - b);
  let gap = 360 - s[s.length - 1] + s[0];
  for (let i = 1; i < s.length; i++) gap = Math.max(gap, s[i] - s[i - 1]);
  return Math.round((360 - gap) * 10) / 10;
}

export function resolveColor(c: Rgbw | string | undefined, palette: Palette | undefined, where: string): Rgbw | undefined {
  if (c === undefined || typeof c === "object") return c;
  const hit = palette?.colors[c] ?? Object.entries(palette?.colors ?? {}).find(([k]) => k.toLowerCase() === c.toLowerCase())?.[1];
  if (!hit) throw new Error(`${where}: color "${c}" is not in the palette${palette ? ` (${Object.keys(palette.colors).join(", ")})` : " (no palette given)"}`);
  return hit;
}

const COLOR_ATTR = /^Color(RGB|_|$)|^Hue$|^Saturation$/i;

/** Style problems of one look: hue spread over its colours (parts and colour phaser steps) and colour phase spans. */
export function styleProblems(look: LookDef, palette: Palette | undefined, name: string): string[] {
  const out: string[] = [];
  const maxSpread = palette?.style?.max_hue_spread ?? 60;
  const maxPhase = palette?.style?.max_color_phase ?? 180;
  const colors: Rgbw[] = [];
  for (const p of look.parts ?? []) {
    const c = resolveColor(p.color, palette, `${name}`);
    if (c) colors.push(c);
  }
  for (const ph of look.phasers ?? []) {
    const steps = (ph.steps as Array<{ values?: Record<string, unknown> }> | undefined) ?? [];
    const colorSteps = steps.filter((s) => Object.keys(s.values ?? {}).some((a) => COLOR_ATTR.test(a)));
    for (const s of colorSteps) {
      const v = s.values ?? {};
      const n = (k: string) => (typeof v[k] === "number" ? (v[k] as number) : typeof v[k] === "object" && v[k] ? Number((v[k] as { absolute?: number }).absolute) : undefined);
      colors.push({ red: n("ColorRGB_R"), green: n("ColorRGB_G"), blue: n("ColorRGB_B") });
    }
    const phase = (ph.phaser as { phase?: unknown } | undefined)?.phase;
    if (colorSteps.length && phase && typeof phase === "object") {
      const p = phase as { from?: number; to?: number; step?: number };
      const span = p.to !== undefined ? Math.abs(p.to - (p.from ?? 0)) : undefined;
      if (span !== undefined && span > maxPhase) out.push(`${name}: a colour phaser spreads its phase over ${span}° (style: at most ${maxPhase}°): every fixture would show another colour`);
    }
    if (colorSteps.length && phase === "spread") out.push(`${name}: a colour phaser with phase "spread" puts the whole cycle across the fixtures (a rainbow); use a small {from, to}`);
  }
  const hues = colors.map(hueOf).filter((h): h is number => h !== undefined);
  const spread = hueSpread(hues);
  if (spread > maxSpread) out.push(`${name}: its colours span ${spread}° of hue (style: at most ${maxSpread}°, one colour family, no rainbow)`);
  return out;
}

/** gma3_store_look_preset arguments for a library look: colours resolved, targets remapped. */
export function lookToPresetArgs(look: LookDef, o: { preset: string; name: string; palette?: Palette; target_map?: Record<string, string>; existing?: string }): Record<string, unknown> {
  const map = (t: string | number) => o.target_map?.[String(t)] ?? t;
  return {
    preset: o.preset,
    name: o.name,
    ...(o.existing ? { existing: o.existing } : {}),
    ...(look.parts?.length ? { parts: look.parts.map((p, i) => ({ ...p, targets: p.targets.map(map), ...(p.color !== undefined ? { color: resolveColor(p.color, o.palette, `${o.name} part ${i + 1}`) } : {}) })) } : {}),
    ...(look.phasers?.length ? { phasers: look.phasers.map((ph) => ({ ...ph, ...(Array.isArray(ph.targets) ? { targets: (ph.targets as Array<string | number>).map(map) } : {}), ...(typeof ph.group === "number" && o.target_map?.[`Group ${ph.group}`] ? { group: Number(o.target_map[`Group ${ph.group}`].replace(/\D+/g, "")) } : {}) })) } : {}),
    exclusive: true,
  };
}

const ok = (r: InvokeResult) => !r.isError && (typeof r.result !== "object" || r.result === null || !("outcome" in r.result) || r.result.outcome === "succeeded");

export function nextPreset(start: string, i: number): string {
  const m = start.match(/^(\d+)\.(\d+)$/);
  if (!m) throw new Error(`start_preset must be "<pool>.<number>", got ${start}`);
  return `${m[1]}.${Number(m[2]) + i}`;
}

export async function applyLibrary(invoke: Invoke, a: { library: LookLibrary | string; looks?: Record<string, string>; start_preset?: string; palette?: Palette | string; target_map?: Record<string, string>; style?: "check" | "enforce" | "off"; existing?: string; preview?: boolean }) {
  const lib = loadJson<LookLibrary>(a.library, "library")!;
  if (!lib?.looks || !Object.keys(lib.looks).length) throw new Error("the library has no looks");
  const palette = loadJson<Palette>(a.palette ?? lib.palette, "palette");
  if (palette) validatePalette(palette);
  const names = a.looks ? Object.keys(a.looks) : Object.keys(lib.looks);
  const plan: Array<{ look: string; preset: string; args: Record<string, unknown>; style: string[] }> = [];
  names.forEach((n, i) => {
    const look = lib.looks[n];
    if (!look) throw new Error(`the library has no look "${n}" (looks: ${Object.keys(lib.looks).join(", ")})`);
    const preset = a.looks?.[n] ?? (a.start_preset ? nextPreset(a.start_preset, i) : undefined);
    if (!preset) throw new Error(`no preset number for look "${n}": give looks {name: "21.n"} or start_preset`);
    const style = a.style === "off" ? [] : styleProblems(look, palette, n);
    plan.push({ look: n, preset, args: lookToPresetArgs(look, { preset, name: n, palette, target_map: a.target_map, existing: a.existing }), style });
  });
  const styleErrors = plan.flatMap((p) => p.style);
  if (a.style === "enforce" && styleErrors.length) return { result: { operation: "apply_look_library", outcome: "failed", error: "style check failed; nothing was stored", style: styleErrors }, isError: true };
  if (a.preview) return { result: { operation: "apply_look_library", outcome: "preview", looks: plan.map((p) => ({ look: p.look, preset: p.preset, args: p.args })), style: styleErrors }, isError: false };
  const items: Array<Record<string, unknown>> = [];
  let bad = 0;
  for (const p of plan) {
    const r = await invoke("gma3_store_look_preset", p.args);
    if (!ok(r)) bad++;
    items.push({ look: p.look, preset: p.preset, ok: ok(r), summary: typeof r.result === "object" ? r.result?.summary ?? r.result?.error : r.text.slice(0, 300) });
  }
  const outcome = bad === 0 ? "succeeded" : bad === plan.length ? "failed" : "partial";
  return { result: { operation: "apply_look_library", outcome, items, style: styleErrors }, isError: outcome !== "succeeded" };
}

const rgbw = z.object({ red: z.number().min(0).max(100).optional(), green: z.number().min(0).max(100).optional(), blue: z.number().min(0).max(100).optional(), white: z.number().min(0).max(100).optional() });
const paletteSchema = z.object({ name: z.string().optional(), colors: z.record(z.string(), rgbw), style: z.object({ max_hue_spread: z.number().optional(), max_color_phase: z.number().optional() }).optional() });

export const registerPaletteTools: RegisterTools = (server, ctx) => {
  server.registerTool(
    "gma3_palette",
    {
      title: "Colour palette of a show",
      description:
        "A show's colour family as a JSON file: action \"save\" writes {name, colors: {name: {red, green, blue, white}} (percent), style: {max_hue_spread (default 60°), max_color_phase (default 180°)}} to file; \"show\" reads it; " +
        "\"check\" checks looks (a look library file or looks inline) against it: the hues of one look must stay within max_hue_spread (no rainbow) and colour phasers within max_color_phase. " +
        "gma3_store_look_preset (palette argument) and gma3_look_library take colours by name from it. No console access.",
      inputSchema: {
        action: z.enum(["save", "show", "check"]),
        file: z.string().optional().describe("Palette JSON file (default GMA3_PALETTE)"),
        palette: paletteSchema.optional().describe("For save: the palette"),
        looks: z.union([z.string(), z.record(z.string(), z.any())]).optional().describe("For check: a look library file or {name: look}"),
      },
    },
    async (args) => {
      try {
        const file = args.file ?? process.env.GMA3_PALETTE;
        if (args.action === "save") {
          if (!file || !args.palette) throw new Error("save needs file and palette");
          savePalette(file, args.palette as Palette);
          return json({ saved: file, colors: Object.keys(args.palette.colors) });
        }
        const p = args.palette ? (args.palette as Palette) : loadJson<Palette>(file, "palette");
        if (!p) throw new Error("give file (or GMA3_PALETTE) or palette");
        validatePalette(p);
        if (args.action === "show") return json({ ...p, hues: Object.fromEntries(Object.entries(p.colors).map(([k, c]) => [k, hueOf(c) ?? null])) });
        const looks = typeof args.looks === "string" ? loadJson<LookLibrary>(args.looks, "library")!.looks : ((args.looks ?? {}) as Record<string, LookDef>);
        const problems = Object.entries(looks).flatMap(([n, l]) => styleProblems(l, p, n));
        return { ...json({ ok: !problems.length, problems }), ...(problems.length ? { isError: true } : {}) };
      } catch (err) {
        return { ...json({ error: (err as Error).message }), isError: true };
      }
    },
  );
  server.registerTool(
    "gma3_look_library",
    {
      title: "Look library: save and apply named looks",
      description:
        "A library of named looks (\"intro\", \"hook\", \"breakdown\" -> parts per target group: intensity, color (RGBW or a palette name), values, presets; phasers) in a JSON file, to reuse in another show or song. " +
        "action \"save\": write looks (and optionally a palette) to file, merged with the looks already in it (merge: false replaces); \"list\": the looks in a file; \"apply\": store looks as presets with gma3_store_look_preset (one per look; looks {name: \"21.n\"} or start_preset numbering them in order), " +
        "target_map remaps targets for another show ({\"Group 3\": \"Group 12\"}), palette overrides the library's colours, style \"check\" (default: problems reported), \"enforce\" (refused before anything is stored) or \"off\". preview: true returns the planned calls.",
      inputSchema: {
        action: z.enum(["save", "list", "apply"]),
        file: z.string(),
        looks: z.record(z.string(), z.any()).optional().describe("save: {name: look}; apply: {name: \"pool.number\"} to pick and number looks"),
        palette: z.union([z.string(), paletteSchema]).optional(),
        merge: z.boolean().optional(),
        start_preset: z.string().optional(),
        target_map: z.record(z.string(), z.string()).optional(),
        style: z.enum(["check", "enforce", "off"]).optional(),
        existing: z.enum(["refuse", "merge", "overwrite"]).optional(),
        preview: z.boolean().optional(),
      },
    },
    async (args) => {
      try {
        if (args.action === "save") {
          if (!args.looks) throw new Error("save needs looks");
          const old = args.merge === false || !fs.existsSync(args.file) ? { looks: {} } : loadJson<LookLibrary>(args.file, "library")!;
          const lib: LookLibrary = { ...old, ...(args.palette ? { palette: args.palette as Palette | string } : {}), looks: { ...old.looks, ...(args.looks as Record<string, LookDef>) } };
          for (const [n, l] of Object.entries(lib.looks)) if (!l || (!l.parts?.length && !l.phasers?.length)) throw new Error(`look "${n}" needs parts or phasers`);
          fs.mkdirSync(path.dirname(path.resolve(args.file)), { recursive: true });
          fs.writeFileSync(args.file, JSON.stringify(lib, null, 2) + "\n", "utf8");
          return json({ saved: args.file, looks: Object.keys(lib.looks) });
        }
        if (args.action === "list") {
          const lib = loadJson<LookLibrary>(args.file, "library")!;
          return json({ file: args.file, palette: typeof lib.palette === "string" ? lib.palette : lib.palette?.name ?? (lib.palette ? "inline" : null), looks: Object.entries(lib.looks).map(([n, l]) => ({ look: n, parts: l.parts?.length ?? 0, phasers: l.phasers?.length ?? 0, targets: [...new Set((l.parts ?? []).flatMap((p) => p.targets.map(String)))], ...(l.note ? { note: l.note } : {}) })) });
        }
        if (!ctx.invoke) throw new Error("no tool registry");
        const { result, isError } = await applyLibrary(ctx.invoke, { library: args.file, looks: args.looks as Record<string, string> | undefined, start_preset: args.start_preset, palette: args.palette as Palette | string | undefined, target_map: args.target_map, style: args.style, existing: args.existing, preview: args.preview });
        return { ...json(result), ...(isError ? { isError: true } : {}) };
      } catch (err) {
        return { ...json({ error: (err as Error).message }), isError: true };
      }
    },
  );
};
