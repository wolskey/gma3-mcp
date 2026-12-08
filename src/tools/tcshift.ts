/**
 * gma3_shift_timecode: move a timecode show's events by an offset (all of them, a time window, some sequences), with
 * a before/after preview, and gma3_timecode_annotated: the events listed with cue names and the song map's sections.
 *
 * An event is addressed as <timecode addr>.<group>.<track>.<range>.<subtrack>.<index> (timecode.read gives the parts;
 * live 2026-12-08: 14.14.1.15.9.1.1.1.1.2 is the CmdEvent at 7.011 s) and moved by writing its RawTime
 * (seconds x 2^24), read back exactly. A playing show is refused. Events keep their storage order; the show runs them
 * by time, so shifting a window past other events only changes which comes first in time (reported).
 */
import { z } from "zod";
import type { Gma3Bridge } from "../bridge.js";
import { json, type RegisterTools } from "./context.js";
import { findSongMap, type SongMap } from "./songshow.js";

export const RAW_PER_SECOND = 2 ** 24;

export interface TcEvent {
  group: number;
  track: number;
  range: number;
  subtrack: number;
  index: number;
  raw: number;
  token?: string;
  cue?: { sequence?: number; no?: number; name?: string } | null;
}

export interface TcRead {
  addr: string;
  playing?: boolean | string;
  truncated?: boolean;
  tracks?: Array<{ group: number; track: number; target?: { no?: number; name?: string; class?: string } }>;
  events: TcEvent[];
}

export const eventAddr = (tc: string, e: TcEvent) => `${tc}.${e.group}.${e.track}.${e.range}.${e.subtrack}.${e.index}`;
const sec = (raw: number) => Math.round((raw / RAW_PER_SECOND) * 1000) / 1000;

export interface ShiftPlanItem {
  ref: string;
  sequence?: number;
  token?: string;
  cue?: string;
  before: number;
  after: number;
  rawBefore: number;
  rawAfter: number;
}

export function planShift(r: TcRead, o: { offset_ms: number; from?: number; to?: number; sequences?: number[] }): { items: ShiftPlanItem[]; crossings: number } {
  const delta = Math.round((o.offset_ms / 1000) * RAW_PER_SECOND);
  const seqOf = new Map((r.tracks ?? []).map((t) => [`${t.group}.${t.track}`, t.target?.class === "Sequence" ? t.target?.no : undefined]));
  const items: ShiftPlanItem[] = [];
  for (const e of r.events) {
    const t = e.raw / RAW_PER_SECOND;
    if (o.from !== undefined && t < o.from - 1e-6) continue;
    if (o.to !== undefined && t > o.to + 1e-6) continue;
    const seq = seqOf.get(`${e.group}.${e.track}`) ?? e.cue?.sequence;
    if (o.sequences?.length && (seq === undefined || !o.sequences.includes(seq))) continue;
    const after = e.raw + delta;
    if (after < 0) throw new Error(`the event at ${sec(e.raw)} s would move before 0 (${sec(after)} s); nothing was changed`);
    items.push({ ref: eventAddr(r.addr, e), sequence: seq, token: e.token, cue: e.cue?.name, before: sec(e.raw), after: sec(after), rawBefore: e.raw, rawAfter: after });
  }
  // Events not moved that a moved one now passes (same track): their order in time changes.
  const moved = new Set(items.map((i) => i.rawBefore));
  let crossings = 0;
  if (o.from !== undefined || o.to !== undefined || o.sequences?.length) {
    for (const i of items) for (const e of r.events) if (!moved.has(e.raw) && (e.raw - i.rawBefore) * (e.raw - i.rawAfter) < 0) crossings++;
  }
  return { items, crossings };
}

export async function shiftTimecode(bridge: Gma3Bridge, a: { timecode: number; offset_ms: number; from?: number; to?: number; sequences?: number[]; preview?: boolean; exclusive?: boolean }, t: number) {
  const operation = "shift_timecode";
  const fail = (error: string, extra: Record<string, unknown> = {}) => ({ result: { operation, outcome: "failed", error, ...extra }, isError: true });
  if (!a.preview && a.exclusive !== true) return fail("exclusive must be true");
  if (!Number.isFinite(a.offset_ms) || a.offset_ms === 0) return fail("offset_ms must be a non-zero number of milliseconds (negative moves earlier)");
  const r = (await bridge.request("timecode.read", { timecode: a.timecode }, t)) as TcRead;
  if (r.truncated) return fail(`Timecode ${a.timecode} has more events than one read returns; not shifted`);
  if (r.playing === true || r.playing === "Yes") return fail(`Timecode ${a.timecode} is playing; stop it first (Off Timecode ${a.timecode})`);
  let plan: ReturnType<typeof planShift>;
  try {
    plan = planShift(r, a);
  } catch (err) {
    return fail((err as Error).message);
  }
  if (plan.items.some((i) => !i.ref)) return fail("internal: an event could not be addressed; nothing was changed");
  const preview = plan.items.map(({ ref: _r, rawBefore: _a, rawAfter: _b, ...rest }) => rest);
  const warnings = plan.crossings ? [`${plan.crossings} moved event(s) now pass events that stay: their order in time changes`] : [];
  if (a.preview) return { result: { operation, outcome: "preview", summary: `${plan.items.length} event(s) would move by ${a.offset_ms} ms; nothing was changed`, events: preview, warnings }, isError: false };
  if (!plan.items.length) return fail("no event matches from/to/sequences");
  const failedRefs: string[] = [];
  for (const i of plan.items) {
    try {
      const res = (await bridge.request("set", { ref: i.ref, property: "RawTime", value: String(i.rawAfter) }, t)) as { value?: unknown };
      if (Number(String(res?.value ?? "").trim()) !== i.rawAfter) failedRefs.push(`${i.ref} reads ${JSON.stringify(res?.value)}`);
    } catch (err) {
      failedRefs.push(`${i.ref}: ${(err as Error).message}`);
      break;
    }
  }
  const outcome = failedRefs.length ? (failedRefs.length >= plan.items.length ? "failed" : "partial") : "succeeded";
  return { result: { operation, outcome, summary: `${plan.items.length - failedRefs.length} of ${plan.items.length} event(s) moved by ${a.offset_ms} ms and read back`, events: preview, warnings, ...(failedRefs.length ? { failed: failedRefs.slice(0, 20) } : {}) }, isError: outcome !== "succeeded" };
}

/** Events with cue names and the song map's section at their time ("35.036 s – drop 1 – strobo"). */
export function annotate(r: TcRead, map?: SongMap): Array<{ t: number; section?: string; sequence?: number; action?: string; cue?: string; line: string }> {
  const seqOf = new Map((r.tracks ?? []).map((t) => [`${t.group}.${t.track}`, t.target?.no]));
  const sections = [...(map?.sections ?? [])].sort((a, b) => a.start - b.start);
  return [...r.events]
    .sort((a, b) => a.raw - b.raw)
    .map((e) => {
      const t = sec(e.raw);
      const s = [...sections].reverse().find((x) => x.start <= t + 1e-6);
      const section = s ? s.name ?? s.letter : undefined;
      const seq = seqOf.get(`${e.group}.${e.track}`) ?? e.cue?.sequence;
      const what = e.cue?.name ? `${String(e.token ?? "").toLowerCase()} ${e.cue.name}` : String(e.token ?? "").toLowerCase();
      return { t, ...(section ? { section } : {}), ...(seq !== undefined ? { sequence: seq } : {}), action: e.token, ...(e.cue?.name ? { cue: e.cue.name } : {}), line: `${t.toFixed(3)} s – ${section ?? "-"} – seq ${seq ?? "?"} ${what}` };
    });
}

export const registerTimecodeShiftTools: RegisterTools = (server, ctx) => {
  server.registerTool(
    "gma3_shift_timecode",
    {
      title: "Shift timecode events",
      description:
        "Move a timecode show's events by offset_ms (negative = earlier): all of them, those from..to (seconds), and/or those of some sequences. preview: true lists every event's time before and after and changes nothing. " +
        "Each event's RawTime is written and read back exactly; a playing show and an event that would move before 0 are refused; a moved window that passes events that stay is reported (their order in time changes). Requires exclusive: true.",
      inputSchema: {
        timecode: z.number().int().min(1),
        offset_ms: z.number(),
        from: z.number().min(0).optional(),
        to: z.number().min(0).optional(),
        sequences: z.array(z.number().int()).optional(),
        preview: z.boolean().optional(),
        exclusive: z.boolean().optional(),
      },
    },
    async (args) => {
      try {
        const { result, isError } = await ctx.mutations.run(() => shiftTimecode(ctx.bridge, args, ctx.requestTimeoutMs));
        return { ...json(result), ...(isError ? { isError: true } : {}) };
      } catch (err) {
        return { ...json({ operation: "shift_timecode", outcome: "failed", error: (err as Error).message }), isError: true };
      }
    },
  );
  server.registerTool(
    "gma3_timecode_annotated",
    {
      title: "Timecode events with cues and song sections",
      description:
        "Read-only. A timecode show's events in time order, each with its sequence, action, cue name and, with song (a fragment of an analysed song's name in the songmap cache, or a song_map.json path), the song section at that time: lines like \"35.036 s – drop 1 – seq 4 goto Strobo\". from/to (seconds) limit the list.",
      inputSchema: {
        timecode: z.number().int().min(1),
        song: z.string().optional(),
        from: z.number().optional(),
        to: z.number().optional(),
      },
    },
    async (args) => {
      try {
        const r = (await ctx.bridge.request("timecode.read", { timecode: args.timecode }, ctx.requestTimeoutMs)) as TcRead;
        const map = args.song ? findSongMap(args.song).map : undefined;
        const events = annotate(r, map).filter((e) => (args.from === undefined || e.t >= args.from) && (args.to === undefined || e.t <= args.to));
        return json({ timecode: args.timecode, count: events.length, ...(r.truncated ? { truncated: true } : {}), lines: events.map((e) => e.line), events });
      } catch (err) {
        return { ...json({ error: (err as Error).message }), isError: true };
      }
    },
  );
};

