/**
 * Effects in the song's tempo and the accent track (fork additions).
 *
 *   gma3_build_tempo_effect  a phaser preset whose speed and cycle follow the song (BPM from the song map or given):
 *                            wave, pulse, strobe or chase on a dimmer (and optional colour steps), one cycle per
 *                            `beats` beats; block phases as {from: 0, to: 360 - 360/blocks} (5 blocks: 0 -> 288),
 *                            never "spread" (with blocks the console gives the last block the first one's phase).
 *   gma3_build_accent_track  flashes on rank-3 accents and strobe on drops of a song map: its own sequence with
 *                            priority High (the main sequence gets OffWhenOverridden No), a short OffCue fade,
 *                            timecode events Goto + Off after hold (flash, 0.12 s) or one beat (strobe), appended to an
 *                            existing timecode as a new track group (a sound track there stays).
 * Both build through the structured tools (gma3_build_phaser, gma3_store_cues, gma3_set_property,
 * gma3_configure_sequence, gma3_build_timecode) with their checks and read-back.
 */
import { z } from "zod";
import type { Invoke, InvokeResult } from "../registry.js";
import { json, type RegisterTools } from "./context.js";
import { findSongMap, planAccents, presetRef, type SongMap } from "./songshow.js";

export type FxKind = "wave" | "pulse" | "strobe" | "chase";

const r3 = (n: number) => Math.round(n * 1000) / 1000;

/** Block phases that spread evenly without the console's spread quirk: 0 .. 360 - 360/blocks. */
export function blockPhase(blocks: number): { from: number; to: number } {
  if (!Number.isInteger(blocks) || blocks < 2) throw new Error("blocks must be an integer >= 2");
  return { from: 0, to: r3(360 - 360 / blocks) };
}

/** Steps of one cycle (widths in percent of a beat, adding up to beats x 100). */
export function fxSteps(kind: FxKind, o: { beats: number; max: number; floor: number; per_beat?: number; colors?: Array<Record<string, number>> }): Array<Record<string, unknown>> {
  const total = o.beats * 100;
  const dim = (v: number, extra: Record<string, unknown> = {}) => ({ values: { Dimmer: v }, ...extra });
  switch (kind) {
    case "wave":
      // A smooth rise and fall (sine through accel/decel -100).
      return [dim(o.max, { width: total / 2, transition: 100, accel: -100, decel: -100 }), dim(o.floor, { width: total / 2, transition: 100, accel: -100, decel: -100 })];
    case "pulse":
      // A hit on the beat and a decay to the floor.
      return [dim(o.max, { width: total * 0.15, transition: 0 }), dim(o.floor, { width: total * 0.85, transition: 100 })];
    case "strobe": {
      const n = Math.max(1, Math.round((o.per_beat ?? 4) * o.beats));
      if (n > 8) throw new Error("strobe: at most 16 steps per cycle (per_beat x beats <= 8)");
      const w = total / n;
      return Array.from({ length: n }, () => [dim(o.max, { width: w * 0.3, transition: 0 }), dim(0, { width: w * 0.7, transition: 0 })]).flat();
    }
    case "chase": {
      const cs = o.colors?.length ? o.colors : [{}];
      if (cs.length > 16) throw new Error("chase: at most 16 colours");
      return cs.map((c) => ({ values: { Dimmer: o.max, ...c }, width: total / cs.length, transition: 99 }));
    }
  }
}

export function tempoOf(map: SongMap | undefined, bpm: number | undefined): number {
  const b = bpm ?? map?.grid?.bpm ?? (map?.grid?.beat_period ? 60 / map.grid.beat_period : undefined);
  if (!b || !Number.isFinite(b) || b <= 0) throw new Error("no tempo: give bpm or a song whose map has grid.bpm");
  return Math.round(b * 1000) / 1000;
}

export interface TempoFxArgs {
  preset: string;
  name?: string;
  kind: FxKind;
  song?: string;
  bpm?: number;
  beats?: number;
  fixtures?: Array<string | number>;
  group?: number;
  blocks?: number;
  phase?: { from: number; to: number };
  max?: number;
  floor?: number;
  per_beat?: number;
  colors?: Array<{ red?: number; green?: number; blue?: number; white?: number }>;
  existing?: "refuse" | "merge" | "overwrite";
  exclusive?: boolean;
  preview?: boolean;
}

export function planTempoEffect(a: TempoFxArgs, map?: SongMap): Record<string, unknown> {
  const bpm = tempoOf(map, a.bpm);
  const beats = a.beats ?? (a.kind === "wave" ? 4 : 1);
  if (!(beats >= 1)) throw new Error("beats must be >= 1 (one cycle lasts at least one beat)");
  if ((a.fixtures === undefined) === (a.group === undefined)) throw new Error("give fixtures or group");
  const colors = a.colors?.map((c) => Object.fromEntries(Object.entries({ ColorRGB_R: c.red, ColorRGB_G: c.green, ColorRGB_B: c.blue, ColorRGB_W: c.white }).filter(([, v]) => v !== undefined)) as Record<string, number>);
  const steps = fxSteps(a.kind, { beats, max: a.max ?? 100, floor: a.floor ?? 0, per_beat: a.per_beat, colors });
  const phase = a.phase ?? (a.blocks ? blockPhase(a.blocks) : undefined);
  return {
    preset: a.preset,
    ...(a.name ? { name: a.name } : {}),
    ...(a.fixtures ? { fixtures: a.fixtures } : { group: a.group }),
    steps,
    phaser: { speed_bpm: bpm, measure: beats, ...(phase ? { phase } : {}) },
    ...(a.existing ? { existing: a.existing } : {}),
    ...(a.preview ? { preview: true } : { exclusive: true }),
  };
}

export interface AccentTrackArgs {
  song: string;
  timecode: number;
  sequence: { number: number; name?: string };
  main_sequence?: number;
  fixtures?: string;
  flash_preset: string;
  strobe_preset?: string;
  min_rank?: number;
  drops?: boolean;
  hold?: number;
  strobe_beats?: number;
  off_fade?: number;
  replace_cues?: boolean;
  exclusive?: boolean;
  preview?: boolean;
}

/** Flash events on accents, strobe events on drop starts; flashes inside a strobe are dropped. */
export function planAccentEvents(map: SongMap, o: { min_rank?: number; drops?: boolean; hold?: number; strobe_beats?: number; strobe?: boolean }) {
  const beat = map.grid?.beat_period ?? (map.grid?.bpm ? 60 / map.grid.bpm : 0.5);
  const strobeLen = (o.strobe_beats ?? 1) * beat;
  const drops = o.drops !== false && o.strobe ? (map.sections ?? []).filter((s) => /drop/i.test(`${s.kind ?? ""} ${s.name ?? ""}`)).map((s) => r3(s.start)) : [];
  const inStrobe = (t: number) => drops.some((d) => t >= d - 0.02 && t < d + strobeLen);
  const flashes = (map.accents ?? []).filter((x) => (x.rank ?? 0) >= (o.min_rank ?? 3)).map((x) => r3(x.t)).filter((t) => !inStrobe(t));
  const events: Array<{ at: number; action: "goto" | "off"; cue?: number }> = [];
  for (const e of planAccents(flashes, o.hold ?? 0.12)) events.push(e);
  for (const d of drops) events.push({ at: d, action: "goto", cue: 2 }, { at: r3(d + strobeLen), action: "off" });
  events.sort((a, b) => a.at - b.at || (a.action === "goto" ? -1 : 1));
  // An Off that lands after the next Goto would kill it: pull it before.
  for (let i = 0; i < events.length; i++) {
    if (events[i].action !== "off") continue;
    const next = events.slice(i + 1).find((e) => e.action === "goto");
    if (next && events[i].at >= next.at) events[i].at = r3(next.at - 0.01);
  }
  events.sort((a, b) => a.at - b.at);
  return { events, flashes: flashes.length, drops: drops.length };
}

const ok = (r: InvokeResult) => !r.isError && (typeof r.result !== "object" || r.result === null || !("outcome" in r.result) || r.result.outcome === "succeeded");

export function planAccentTrack(a: AccentTrackArgs, map: SongMap) {
  const ev = planAccentEvents(map, { min_rank: a.min_rank, drops: a.drops, hold: a.hold, strobe_beats: a.strobe_beats, strobe: !!a.strobe_preset });
  if (!ev.events.length) throw new Error("no accents or drops in the song map for these settings");
  if (!a.fixtures) throw new Error("fixtures (the target of the flash and strobe looks) is required");
  const cues = [{ cue: 1, name: "Flash", fade: 0, fixtures: a.fixtures, presets: [presetRef(a.flash_preset)] }, ...(a.strobe_preset ? [{ cue: 2, name: "Strobe", fade: 0, fixtures: a.fixtures, presets: [presetRef(a.strobe_preset)] }] : [])];
  const calls: Array<{ tool: string; args: Record<string, unknown>; why: string }> = [
    { tool: "gma3_store_cues", args: { sequence: a.sequence.number, ...(a.sequence.name ? { sequence_name: a.sequence.name } : {}), mode: "create", ...(a.replace_cues ? { replace: true } : {}), cues, sequence_settings: { priority: "high", tracking: false }, exclusive: true }, why: "accent sequence: High, cue 1 flash, cue 2 strobe" },
    { tool: "gma3_set_property", args: { ref: `Sequence ${a.sequence.number} OffCue Part 0`, property: "CueInFade", value: String(a.off_fade ?? 0.1) }, why: "a short fade-out on Off" },
  ];
  if (a.main_sequence !== undefined) calls.push({ tool: "gma3_configure_sequence", args: { sequence: a.main_sequence, off_when_overridden: false }, why: "the High override must not switch the main sequence off" });
  calls.push({ tool: "gma3_build_timecode", args: { timecode: a.timecode, mode: "append", tracks: [{ sequence: a.sequence.number, events: ev.events }] }, why: "the accent events as a new track group (the existing tracks and the sound track stay)" });
  return { calls, events: ev.events, flashes: ev.flashes, drops: ev.drops };
}

export async function runCalls(invoke: Invoke, calls: Array<{ tool: string; args: Record<string, unknown>; why: string }>) {
  const steps: Array<Record<string, unknown>> = [];
  for (const c of calls) {
    const r = await invoke(c.tool, c.args);
    const good = ok(r);
    steps.push({ tool: c.tool, why: c.why, ok: good, result: typeof r.result === "object" && r.result ? { outcome: r.result.outcome, summary: r.result.summary ?? r.result.error, verification: r.result.verification?.status ?? r.result.verification } : r.text.slice(0, 300) });
    if (!good) return { ok: false, steps };
  }
  return { ok: true, steps };
}

const colorSchema = z.object({ red: z.number().optional(), green: z.number().optional(), blue: z.number().optional(), white: z.number().optional() });

export const registerTempoFxTools: RegisterTools = (server, ctx) => {
  server.registerTool(
    "gma3_build_tempo_effect",
    {
      title: "A phaser in the song's tempo",
      description:
        "Build a phaser preset whose speed follows the song: bpm given or from the song map (song: a fragment of an analysed song's name), one cycle per beats (default 1; wave 4). kind: wave (smooth rise and fall between max and floor), pulse (a hit on the beat and a decay), strobe (per_beat flashes, default 4 = sixteenths), chase (colors stepped). " +
        "fixtures or group; blocks n (the number of phase positions in the group's grid: its columns or blocks) puts them in even phase as {from: 0, to: 360 - 360/n} (5 blocks: 0 -> 288; not \"spread\", which gives the last block the first one's phase); phase {from, to} overrides. Built with gma3_build_phaser (Preview, checked, read back); preview: true returns the plan.",
      inputSchema: {
        preset: z.string(),
        name: z.string().optional(),
        kind: z.enum(["wave", "pulse", "strobe", "chase"]),
        song: z.string().optional(),
        bpm: z.number().positive().optional(),
        beats: z.number().min(1).optional(),
        fixtures: z.array(z.union([z.string(), z.number()])).optional(),
        group: z.number().int().optional(),
        blocks: z.number().int().min(2).optional(),
        phase: z.object({ from: z.number(), to: z.number() }).optional(),
        max: z.number().min(0).max(100).optional(),
        floor: z.number().min(0).max(100).optional(),
        per_beat: z.number().int().min(1).max(8).optional(),
        colors: z.array(colorSchema).optional(),
        existing: z.enum(["refuse", "merge", "overwrite"]).optional(),
        exclusive: z.boolean().optional(),
        preview: z.boolean().optional(),
      },
    },
    async (args) => {
      try {
        if (!ctx.invoke) throw new Error("no tool registry");
        if (!args.preview && args.exclusive !== true) throw new Error("exclusive must be true");
        const call = planTempoEffect(args as TempoFxArgs, args.song ? findSongMap(args.song).map : undefined);
        const r = await ctx.invoke("gma3_build_phaser", call);
        return { ...json({ operation: "build_tempo_effect", plan: call, result: r.result }), ...(r.isError ? { isError: true } : {}) };
      } catch (err) {
        return { ...json({ operation: "build_tempo_effect", outcome: "failed", error: (err as Error).message }), isError: true };
      }
    },
  );
  server.registerTool(
    "gma3_build_accent_track",
    {
      title: "Flashes and strobes on a song's accents",
      description:
        "From a song map (song): flashes on accents of rank >= min_rank (default 3) and, with strobe_preset, strobe on every drop section's start for strobe_beats (default 1 beat; flashes inside it are left out). " +
        "Builds its own sequence (cue 1 flash_preset, cue 2 strobe_preset on fixtures; priority High, Tracking off) with a short OffCue fade (off_fade, default 0.1 s), sets OffWhenOverridden No on main_sequence, and appends a track group to timecode: Goto + Off after hold (default 0.12 s) or after the strobe; an Off is pulled before the next Goto. " +
        "The structured tools do and check each step; a failed step stops the rest. preview: true returns the events and calls. Requires exclusive: true.",
      inputSchema: {
        song: z.string(),
        timecode: z.number().int().min(1),
        sequence: z.object({ number: z.number().int().min(1), name: z.string().optional() }),
        main_sequence: z.number().int().optional(),
        fixtures: z.string(),
        flash_preset: z.string(),
        strobe_preset: z.string().optional(),
        min_rank: z.number().int().min(1).max(3).optional(),
        drops: z.boolean().optional(),
        hold: z.number().min(0.02).max(2).optional(),
        strobe_beats: z.number().min(0.25).max(16).optional(),
        off_fade: z.number().min(0).max(5).optional(),
        replace_cues: z.boolean().optional(),
        exclusive: z.boolean().optional(),
        preview: z.boolean().optional(),
      },
    },
    async (args) => {
      try {
        if (!ctx.invoke) throw new Error("no tool registry");
        if (!args.preview && args.exclusive !== true) throw new Error("exclusive must be true");
        const plan = planAccentTrack(args as AccentTrackArgs, findSongMap(args.song).map);
        if (args.preview) return json({ operation: "build_accent_track", outcome: "preview", flashes: plan.flashes, drops: plan.drops, events: plan.events, calls: plan.calls });
        const run = await runCalls(ctx.invoke, plan.calls);
        return { ...json({ operation: "build_accent_track", outcome: run.ok ? "succeeded" : "failed", flashes: plan.flashes, drops: plan.drops, events: plan.events.length, steps: run.steps }), ...(run.ok ? {} : { isError: true }) };
      } catch (err) {
        return { ...json({ operation: "build_accent_track", outcome: "failed", error: (err as Error).message }), isError: true };
      }
    },
  );
};
