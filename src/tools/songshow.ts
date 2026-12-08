/**
 * gma3_build_song_show: a timecode show for one song from its song map and a list of looks, the recipe that worked
 * on onPC 2.5.1 (Kombi, Dobrze wiem, Ganjaman, Die Welt brennt; live 2026-12-04..08):
 *
 *   - main sequence: Tracking off, cues in time order 1..N (a repeat is its own cue), every cue one look (typically a
 *     look preset 21.n on one group) with its own fade (a call-level fade did not reach the cues);
 *   - accent sequence (optional): priority High, cue 1 = the flash look, Tracking off; each accent is Goto cue 1 at t
 *     and Off at t + hold; the OffCue's Part 0 fade (CueInFade) makes the Off fade out. The main sequence gets
 *     OffWhenOverridden No, or the High override would switch the whole show off;
 *   - timecode: one track per sequence (Goto events, accents Goto/Off), tc_slot internal (-2);
 *   - sound (optional): imported with gma3_import_sound (WAV 44.1k/16, pool limit, empty-sound check), then either on a
 *     timecode track (Store Timecode t.1.k + Assign Sound n At Timecode t.1.k, after the build: a replace deletes the
 *     sound track) or as Go+ Sound n in cue 1 at 0:00 and Off Sound n in the OffCue (when the track stays silent).
 *
 * The song map is songmap's song_map.json (C:\Users\...\Tools\songmap: analyze_song / get_song_map): its grid
 * (bpm, first downbeat, beat period, bars), sections and accents. It is read from the songmap cache
 * (GMA3_SONGMAP_DIR, default ~/Tools/songmap/cache) by a fragment of the song's name, or given inline.
 *
 * Every step is a structured tool through the registry (gma3_store_cues, gma3_build_timecode, gma3_set_property,
 * gma3_import_sound) with its own checks and read-back; a failed step stops the rest.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { Invoke, InvokeResult } from "../registry.js";
import { json, type RegisterTools } from "./context.js";

export interface SongGrid {
  bpm?: number;
  beat_period?: number;
  meter?: number;
  first_downbeat?: number;
  bars?: Array<{ bar: number; t: number }>;
}
export interface SongSection {
  id?: number;
  letter?: string;
  name?: string;
  kind?: string;
  label_pl?: string;
  start: number;
  end?: number;
  bar_start?: number;
}
export interface SongAccent {
  t: number;
  rank?: number;
  pos?: string;
}
export interface SongMap {
  source?: { file?: string; wav_for_ma3?: string; duration?: number; music_end?: number };
  grid?: SongGrid;
  sections?: SongSection[];
  accents?: SongAccent[];
}

export function songmapDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.GMA3_SONGMAP_DIR || path.join(os.homedir(), "Tools", "songmap", "cache");
}

const norm = (s: string) => s.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** The song map whose cache folder or source file name contains the fragment (exactly one). */
export function findSongMap(fragment: string, dir: string = songmapDir()): { path: string; map: SongMap } {
  if (fs.existsSync(fragment) && fs.statSync(fragment).isFile()) return { path: fragment, map: JSON.parse(fs.readFileSync(fragment, "utf8")) };
  if (!fs.existsSync(dir)) throw new Error(`the songmap cache ${dir} does not exist (set GMA3_SONGMAP_DIR, or give song_map inline)`);
  const want = norm(fragment);
  const hits: Array<{ path: string; map: SongMap }> = [];
  for (const d of fs.readdirSync(dir)) {
    const p = path.join(dir, d, "song_map.json");
    if (!fs.existsSync(p)) continue;
    let map: SongMap;
    try {
      map = JSON.parse(fs.readFileSync(p, "utf8"));
    } catch {
      continue;
    }
    if (norm(d).includes(want) || norm(map.source?.file ?? "").includes(want)) hits.push({ path: p, map });
  }
  if (hits.length === 1) return hits[0];
  if (!hits.length) throw new Error(`no analysed song matches "${fragment}" in ${dir} (analyze it with songmap first)`);
  throw new Error(`"${fragment}" matches ${hits.length} songs: ${hits.map((h) => path.basename(path.dirname(h.path))).join(", ")}; give a longer fragment`);
}

/** Seconds of bar.beat (beat 1 = the downbeat; fractions allowed), from the bar list when there is one. */
export function timeOf(grid: SongGrid, bar: number, beat = 1): number {
  const meter = grid.meter ?? 4;
  const bars = grid.bars ?? [];
  const i = bars.findIndex((b) => b.bar === bar);
  if (i >= 0) {
    const next = bars[i + 1];
    const barLen = next ? next.t - bars[i].t : (grid.beat_period ?? 60 / (grid.bpm ?? 120)) * meter;
    return bars[i].t + ((beat - 1) * barLen) / meter;
  }
  const period = grid.beat_period ?? (grid.bpm ? 60 / grid.bpm : undefined);
  if (period === undefined || grid.first_downbeat === undefined) throw new Error("the song map's grid has no beat period / first downbeat");
  return grid.first_downbeat + ((bar - 1) * meter + (beat - 1)) * period;
}

export interface CueSpecIn {
  at?: number;
  bar?: number;
  beat?: number;
  section?: string | number;
  preset?: string;
  looks?: Array<Record<string, unknown>>;
  fixtures?: string;
  fade?: number;
  name?: string;
}

export function findSection(sections: SongSection[], key: string | number): SongSection | undefined {
  if (typeof key === "number") return sections.find((s) => s.id === key);
  const k = norm(key);
  return sections.find((s) => norm(s.name ?? "") === k) ?? sections.find((s) => (s.letter ?? "").toLowerCase() === key.toLowerCase()) ?? sections.find((s) => String(s.id) === key);
}

export interface PlannedCue {
  cue: number;
  t: number;
  name: string;
  fade: number;
  fixtures?: string;
  presets?: Array<{ pool: number; preset: number | string }>;
  looks?: Array<Record<string, unknown>>;
  command?: string;
}

export function presetRef(p: string): { pool: number; preset: number | string } {
  const m = String(p).trim().match(/^(\d+)\.(\d+)$/);
  if (!m) throw new Error(`preset must be "<pool>.<number>", got ${JSON.stringify(p)}`);
  return { pool: Number(m[1]), preset: Number(m[2]) };
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;
const cleanName = (s: string) => s.replace(/[\\"$&*?,.;^{}|~]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);

/** The main sequence's cues in time order: explicit cues, or one per section from section_looks. */
export function planMainCues(map: SongMap, o: { cues?: CueSpecIn[]; section_looks?: Record<string, string>; fixtures?: string; fade?: number }): PlannedCue[] {
  const grid = map.grid ?? {};
  const sections = map.sections ?? [];
  const raw: Array<Omit<PlannedCue, "cue">> = [];
  const fade = o.fade ?? 0;
  if (o.cues?.length) {
    o.cues.forEach((c, i) => {
      let t: number;
      let label = c.name;
      if (c.at !== undefined) t = c.at;
      else if (c.bar !== undefined) t = timeOf(grid, c.bar, c.beat ?? 1);
      else if (c.section !== undefined) {
        const s = findSection(sections, c.section);
        if (!s) throw new Error(`cues[${i}]: no section ${JSON.stringify(c.section)} (sections: ${sections.map((x) => x.name ?? x.letter).join(", ")})`);
        t = s.start;
        label ??= s.name ?? s.letter;
      } else throw new Error(`cues[${i}]: give at (seconds), bar (and beat) or section`);
      if (!c.preset && !c.looks?.length) throw new Error(`cues[${i}]: give preset or looks`);
      raw.push({ t: round3(Math.max(0, t)), name: cleanName(label ?? `Cue ${i + 1}`), fade: c.fade ?? fade, ...(c.looks?.length ? { looks: c.looks } : { fixtures: c.fixtures ?? o.fixtures, presets: [presetRef(c.preset!)] }) });
    });
  } else if (o.section_looks) {
    const look = o.section_looks;
    for (const s of sections) {
      const key = [s.name, s.letter, s.kind, s.label_pl].find((k) => k !== undefined && look[k] !== undefined) ?? (look.default !== undefined ? "default" : undefined);
      if (key === undefined) throw new Error(`section ${s.name ?? s.letter} has no look (section_looks keys: name, letter, kind or default)`);
      raw.push({ t: round3(Math.max(0, s.start)), name: cleanName(s.name ?? s.letter ?? `Section ${s.id}`), fade, fixtures: o.fixtures, presets: [presetRef(look[key])] });
    }
  } else throw new Error("give cues or section_looks");
  for (const c of raw) if (!c.looks && !c.fixtures) throw new Error(`cue "${c.name}": no fixtures (give fixtures for the call or the cue)`);
  raw.sort((a, b) => a.t - b.t);
  for (let i = 1; i < raw.length; i++) if (raw[i].t === raw[i - 1].t) throw new Error(`two cues at ${raw[i].t} s (${raw[i - 1].name}, ${raw[i].name})`);
  return raw.map((c, i) => ({ ...c, cue: i + 1 }));
}

/** Accent events: Goto cue 1 at t, Off at t + hold, the Off pulled before the next Goto. */
export function planAccents(times: number[], hold: number): Array<{ at: number; action: "goto" | "off"; cue?: number }> {
  const ts = [...new Set(times.map(round3))].sort((a, b) => a - b);
  const out: Array<{ at: number; action: "goto" | "off"; cue?: number }> = [];
  ts.forEach((t, i) => {
    out.push({ at: t, action: "goto", cue: 1 });
    const next = ts[i + 1];
    const off = next !== undefined ? Math.min(t + hold, next - 0.01) : t + hold;
    if (off > t) out.push({ at: round3(off), action: "off" });
  });
  return out;
}

export interface SongShowArgs {
  song?: string;
  song_map?: SongMap;
  timecode: number;
  timecode_name?: string;
  timecode_mode?: "create" | "replace";
  sequence: { number: number; name?: string };
  replace_cues?: boolean;
  fixtures?: string;
  fade?: number;
  cues?: CueSpecIn[];
  section_looks?: Record<string, string>;
  accents?: {
    sequence: { number: number; name?: string };
    min_rank?: number;
    times?: number[];
    preset?: string;
    looks?: Array<Record<string, unknown>>;
    fixtures?: string;
    hold?: number;
    off_fade?: number;
    priority?: string;
  };
  sound?: { sound: number; file?: string; import?: boolean; mode?: "track" | "cue_command"; track?: number; channels?: "auto" | "stereo" | "mono"; replace?: boolean };
  exclusive?: boolean;
  preview?: boolean;
}

const MAX_CUES_PER_CALL = 100;
const ok = (r: InvokeResult) => !r.isError && (typeof r.result !== "object" || r.result === null || !("outcome" in r.result) || r.result.outcome === "succeeded");
const brief = (r: InvokeResult) => (typeof r.result === "object" && r.result ? { outcome: r.result.outcome, summary: r.result.summary ?? r.result.error, verification: r.result.verification?.status ?? r.result.verification } : r.text.slice(0, 400));

export interface SongShowPlan {
  map: { path?: string; bpm?: number; sections: number; accents: number; duration?: number };
  calls: Array<{ tool: string; args: Record<string, unknown>; why: string }>;
  cues: PlannedCue[];
  accentEvents: number;
}

export function planSongShow(map: SongMap, a: SongShowArgs, mapPath?: string): SongShowPlan {
  const calls: SongShowPlan["calls"] = [];
  const sound = a.sound;
  const cueCommand = sound && sound.mode === "cue_command";
  let cues = planMainCues(map, { cues: a.cues, section_looks: a.section_looks, fixtures: a.fixtures, fade: a.fade });
  if (cueCommand) {
    // The music starts with cue 1 at 0:00: an empty cue with the command when the first look starts later.
    if (cues[0].t > 0) cues = [{ cue: 1, t: 0, name: "Start", fade: 0, command: `Go+ Sound ${sound!.sound}` }, ...cues.map((c) => ({ ...c, cue: c.cue + 1 }))];
    else cues[0] = { ...cues[0], command: `Go+ Sound ${sound!.sound}` };
  }
  if (cues.length > 999) throw new Error(`${cues.length} cues; at most 999`);

  // 1. Sound import first: a full pool refuses before any show data changes.
  if (sound && sound.import !== false) {
    const file = sound.file ?? map.source?.wav_for_ma3;
    if (!file) throw new Error("sound.file is not given and the song map has no source.wav_for_ma3");
    calls.push({ tool: "gma3_import_sound", args: { file, sound: sound.sound, name: cleanName(a.timecode_name ?? a.sequence.name ?? path.basename(file)), ...(sound.channels ? { channels: sound.channels } : {}), ...(sound.replace ? { replace: true } : {}), exclusive: true }, why: "the song as WAV 44.1k/16 in the Sounds pool (limit and empty-sound checked)" });
  }

  // 2. Main sequence, in chunks of 100 cues; settings with the last chunk.
  const accents = a.accents;
  const mainSettings: Record<string, unknown> = { tracking: false, ...(accents ? { off_when_overridden: false } : {}) };
  for (let i = 0; i < cues.length; i += MAX_CUES_PER_CALL) {
    const chunk = cues.slice(i, i + MAX_CUES_PER_CALL);
    const last = i + MAX_CUES_PER_CALL >= cues.length;
    calls.push({
      tool: "gma3_store_cues",
      args: {
        sequence: a.sequence.number,
        ...(i === 0 && a.sequence.name ? { sequence_name: a.sequence.name } : {}),
        mode: "create",
        ...(i === 0 && a.replace_cues ? { replace: true } : {}),
        cues: chunk.map((c) => ({
          cue: c.cue,
          name: c.name,
          fade: c.fade,
          ...(c.command ? { command: c.command } : {}),
          ...(c.looks ? { looks: c.looks } : c.presets ? { fixtures: c.fixtures, presets: c.presets } : {}),
        })),
        ...(last ? { sequence_settings: mainSettings } : {}),
        exclusive: true,
      },
      why: `main sequence cues ${chunk[0].cue}-${chunk[chunk.length - 1].cue} (tracking off, a fade on every cue)`,
    });
  }
  if (cueCommand) calls.push({ tool: "gma3_set_property", args: { ref: `Sequence ${a.sequence.number} OffCue Part 0`, property: "Command", value: `Off Sound ${sound!.sound}` }, why: "the music stops with the sequence (OffCue, not <seq>.0)" });

  // 3. Accent sequence.
  let accentEvents: ReturnType<typeof planAccents> = [];
  if (accents) {
    const times = accents.times ?? (map.accents ?? []).filter((x) => (x.rank ?? 0) >= (accents.min_rank ?? 3)).map((x) => x.t);
    if (!times.length) throw new Error(`no accents (min_rank ${accents.min_rank ?? 3}) in the song map; give accents.times or a lower min_rank`);
    accentEvents = planAccents(times, accents.hold ?? 0.12);
    if (!accents.preset && !accents.looks?.length) throw new Error("accents: give preset (the flash look) or looks");
    const look = accents.looks?.length ? { looks: accents.looks } : { fixtures: accents.fixtures ?? a.fixtures, presets: [presetRef(accents.preset!)] };
    if (!("looks" in look) && !look.fixtures) throw new Error("accents: no fixtures for the flash look");
    calls.push({
      tool: "gma3_store_cues",
      args: { sequence: accents.sequence.number, ...(accents.sequence.name ? { sequence_name: accents.sequence.name } : {}), mode: "create", ...(a.replace_cues ? { replace: true } : {}), cues: [{ cue: 1, name: "Flash", fade: 0, ...look }], sequence_settings: { priority: accents.priority ?? "high", tracking: false }, exclusive: true },
      why: "accent sequence: priority High, cue 1 = the flash",
    });
    calls.push({ tool: "gma3_set_property", args: { ref: `Sequence ${accents.sequence.number} OffCue Part 0`, property: "CueInFade", value: String(accents.off_fade ?? 0.3) }, why: "the flash fades out on Off (OffCue Part 0 fade)" });
  }

  // 4. Timecode.
  const tracks: Array<Record<string, unknown>> = [{ sequence: a.sequence.number, events: cues.map((c) => ({ at: c.t, action: "goto", cue: c.cue })) }];
  if (accents) tracks.push({ sequence: accents.sequence.number, events: accentEvents });
  calls.push({ tool: "gma3_build_timecode", args: { timecode: a.timecode, mode: a.timecode_mode ?? "create", ...(a.timecode_name ? { name: a.timecode_name } : {}), settings: { tc_slot: "internal" }, tracks }, why: "timecode: one track per sequence, tc_slot internal (-2)" });

  // 5. Sound on a timecode track (after the build: a replace deletes the sound track).
  if (sound && !cueCommand) {
    const track = `${a.timecode}.1.${sound.track ?? tracks.length + 1}`;
    calls.push({ tool: "gma3_command", args: { command: `Store Timecode ${track} /NoConfirmation`, via: "bridge" }, why: "a track for the sound" });
    calls.push({ tool: "gma3_command", args: { command: `Assign Sound ${sound.sound} At Timecode ${track}`, via: "bridge" }, why: "the sound on the timecode track" });
  }
  return { map: { path: mapPath, bpm: map.grid?.bpm, sections: map.sections?.length ?? 0, accents: map.accents?.length ?? 0, duration: map.source?.duration }, calls, cues, accentEvents: accentEvents.length };
}

export async function buildSongShow(invoke: Invoke, a: SongShowArgs): Promise<{ result: Record<string, unknown>; isError: boolean }> {
  const operation = "build_song_show";
  if (!a.preview && a.exclusive !== true) return { result: { operation, outcome: "failed", error: "exclusive must be true" }, isError: true };
  let map: SongMap;
  let mapPath: string | undefined;
  try {
    if (a.song_map) map = a.song_map;
    else if (a.song) ({ map, path: mapPath } = findSongMap(a.song));
    else throw new Error("give song (a fragment of an analysed song's name, songmap cache) or song_map");
  } catch (err) {
    return { result: { operation, outcome: "failed", error: (err as Error).message }, isError: true };
  }
  let plan: SongShowPlan;
  try {
    plan = planSongShow(map, a, mapPath);
  } catch (err) {
    return { result: { operation, outcome: "failed", error: `nothing was sent: ${(err as Error).message}` }, isError: true };
  }
  const cueList = plan.cues.map((c) => ({ cue: c.cue, t: c.t, name: c.name, fade: c.fade, look: c.presets?.map((p) => `${p.pool}.${p.preset}`).join("+") ?? (c.looks ? "looks" : c.command ?? "") }));
  if (a.preview) return { result: { operation, outcome: "preview", map: plan.map, cues: cueList, accentEvents: plan.accentEvents, calls: plan.calls }, isError: false };
  const steps: Array<Record<string, unknown>> = [];
  for (const c of plan.calls) {
    const r = await invoke(c.tool, c.args);
    const good = c.tool === "gma3_set_property" && c.args.property === "Command" ? !r.isError : ok(r);
    steps.push({ tool: c.tool, why: c.why, ok: good, result: brief(r) });
    if (!good) {
      return { result: { operation, outcome: steps.length > 1 ? "partial" : "failed", summary: `stopped at ${c.tool} (${c.why}); the steps before it stay`, map: plan.map, cues: cueList, steps, failed: r.result }, isError: true };
    }
  }
  return { result: { operation, outcome: "succeeded", summary: `Timecode ${a.timecode}: ${plan.cues.length} cue(s) on Sequence ${a.sequence.number}${a.accents ? `, ${plan.accentEvents} accent event(s) on Sequence ${a.accents.sequence.number}` : ""}${a.sound ? `, Sound ${a.sound.sound} ${a.sound.mode === "cue_command" ? "started by cue 1" : "on a timecode track"}` : ""}. Play it from Top (Off Timecode does not rewind)`, map: plan.map, cues: cueList, steps }, isError: false };
}

const lookArray = z.array(z.record(z.string(), z.unknown()));

export const registerSongShowTools: RegisterTools = (server, ctx) => {
  server.registerTool(
    "gma3_build_song_show",
    {
      title: "Build a timecode show from a song map",
      description:
        "One song as a timecode show, from its song map (songmap: grid, sections, accents; read from the songmap cache by a fragment of the song's name, GMA3_SONGMAP_DIR, or given inline as song_map) and a list of looks. " +
        "Main sequence: Tracking off, one cue per entry of cues ({at seconds | bar (+beat) | section, preset \"21.n\" or looks, fade, name}) or per section from section_looks (keys: section name, letter, kind or default -> preset), in time order 1..N, a fade on every cue. " +
        "accents (optional): an accent sequence with priority High, cue 1 = the flash look (preset or looks), Goto at every accent of rank >= min_rank (default 3; or times) and Off after hold (default 0.12 s, pulled before the next accent), the OffCue Part 0 fade (off_fade, default 0.3 s) for the fade-out; the main sequence gets OffWhenOverridden No. " +
        "Timecode: one track per sequence, tc_slot internal. sound (optional): imported with gma3_import_sound (file, default the map's wav_for_ma3), then mode \"track\" (default: Store Timecode t.1.k + Assign Sound, after the build) or \"cue_command\" (Go+ Sound n in cue 1 at 0:00, Off Sound n in the OffCue, for a silent track). " +
        "Each step is the structured tool with its own checks and read-back (gma3_store_cues, gma3_set_property, gma3_build_timecode, gma3_import_sound); a failed step stops the rest. preview: true returns the cue list and every planned call. Requires exclusive: true.",
      inputSchema: {
        song: z.string().optional().describe("Fragment of an analysed song's name (songmap cache), or the path of a song_map.json"),
        song_map: z.record(z.string(), z.unknown()).optional().describe("The song map inline (grid, sections, accents, source)"),
        timecode: z.number().int().min(1),
        timecode_name: z.string().optional(),
        timecode_mode: z.enum(["create", "replace"]).optional().describe("create (default) refuses an existing timecode; replace removes its track groups"),
        sequence: z.object({ number: z.number().int().min(1), name: z.string().optional() }),
        replace_cues: z.boolean().optional().describe("Delete the sequences' existing cues first"),
        fixtures: z.string().optional().describe('Target of the look presets, e.g. "Group 9"'),
        fade: z.number().min(0).optional().describe("Default fade of every cue (seconds)"),
        cues: z.array(z.object({ at: z.number().optional(), bar: z.number().optional(), beat: z.number().optional(), section: z.union([z.string(), z.number()]).optional(), preset: z.string().optional(), looks: lookArray.optional(), fixtures: z.string().optional(), fade: z.number().optional(), name: z.string().optional() })).optional(),
        section_looks: z.record(z.string(), z.string()).optional().describe('Section name / letter / kind / "default" -> preset "21.n"'),
        accents: z
          .object({
            sequence: z.object({ number: z.number().int().min(1), name: z.string().optional() }),
            min_rank: z.number().int().min(1).max(3).optional(),
            times: z.array(z.number()).optional(),
            preset: z.string().optional(),
            looks: lookArray.optional(),
            fixtures: z.string().optional(),
            hold: z.number().min(0.02).max(5).optional(),
            off_fade: z.number().min(0).max(10).optional(),
            priority: z.string().optional(),
          })
          .optional(),
        sound: z.object({ sound: z.number().int().min(1), file: z.string().optional(), import: z.boolean().optional(), mode: z.enum(["track", "cue_command"]).optional(), track: z.number().int().min(1).optional(), channels: z.enum(["auto", "stereo", "mono"]).optional(), replace: z.boolean().optional() }).optional(),
        exclusive: z.boolean().optional(),
        preview: z.boolean().optional(),
      },
    },
    async (args) => {
      if (!ctx.invoke) return { ...json({ error: "this server has no tool registry (ctx.invoke)" }), isError: true };
      try {
        const { result, isError } = await buildSongShow(ctx.invoke, args as unknown as SongShowArgs);
        return { ...json(result), ...(isError ? { isError: true } : {}) };
      } catch (err) {
        return { ...json({ operation: "build_song_show", outcome: "failed", error: (err as Error).message }), isError: true };
      }
    },
  );
};

