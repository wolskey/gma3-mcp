/**
 * gma3_import_sound: a song into the Sounds pool, ready for a timecode show (onPC 2.5.1, live 2026-12-07/08).
 *
 * What went wrong by hand and is handled here:
 *   - MP3 on a timecode sound track stays SILENT (the same MP3 plays from the pool): the file is converted to
 *     WAV 44.1 kHz 16-bit with ffmpeg (GMA3_FFMPEG or ffmpeg on PATH) into gma3_library/media/sounds.
 *   - The Sounds pool holds at most 100 MB for all objects (manual 2.5.1, sound_pool.html). An import over the limit
 *     creates an EMPTY Sound (Duration 0, FileSize 0B) without any error. The pool is read first and the import is
 *     refused when the file does not fit; channels "auto" converts to mono (about 5.3 MB per minute) when stereo does
 *     not fit. After the import the Sound is read back and an empty one is a failure.
 *   - After such a failed import `Import Sound Library "x.wav" At Sound n` answered "Object not found"; then
 *     `Import Sound n /File "x.wav" /Path "<sounds folder>" /NoConfirmation` worked. Both are tried in that order.
 *   - Start of the music: on a timecode track (`Store Timecode t.g.k` + `Assign Sound n At Timecode t.g.k`), or, when
 *     the track stays silent, as `Go+ Sound n` in the Part 0 command of the first cue and `Off Sound n` in the OffCue
 *     (the address "<sequence>.0" is NOT the OffCue; "Sequence N OffCue Part 0" is). With the cue command a seek of
 *     the timecode does not move the music: play from Top.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { Gma3Bridge } from "../bridge.js";
import type { Invoke } from "../registry.js";
import { json, type RegisterTools } from "./context.js";

/** The Sounds pool limit for all objects together (manual 2.5.1: "a limit of 100 MB"). */
export const SOUND_POOL_LIMIT = 100 * 1024 * 1024;

export function libraryDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.GMA3_LIBRARY_DIR) return env.GMA3_LIBRARY_DIR;
  if (process.platform === "win32") return path.join(env.ProgramData ?? "C:\\ProgramData", "MALightingTechnology", "gma3_library");
  return path.join(os.homedir(), "MALightingTechnology", "gma3_library");
}

export const soundsDir = (env: NodeJS.ProcessEnv = process.env) => path.join(libraryDir(env), "media", "sounds");

/** "15.7MB", "157B", "1.2 KB", "0B", 1234 -> bytes; undefined when unreadable. */
export function parseFileSize(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  const m = String(v ?? "").trim().match(/^(\d+(?:[.,]\d+)?)\s*([KMGT]?i?B)?$/i);
  if (!m) return undefined;
  const n = Number(m[1].replace(",", "."));
  const unit = (m[2] ?? "B").toUpperCase().replace("I", "");
  const mult = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4 }[unit] ?? 1;
  return Math.round(n * mult);
}

/** Seconds from "189.10", "3m09.10", "0:03:09.1"; undefined when unreadable. */
export function parseDuration(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  const s = String(v ?? "").trim();
  if (!s) return undefined;
  let m = s.match(/^(?:(\d+)h)?(?:(\d+)m)?(\d+(?:\.\d+)?)s?$/i);
  if (m && (m[1] || m[2] || /^\d/.test(s))) return Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3]);
  m = s.match(/^(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/);
  if (m) return Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  return undefined;
}

export interface WavInfo {
  format: number;
  channels: number;
  sampleRate: number;
  bits: number;
}

/** The fmt chunk of a RIFF/WAVE file, or undefined when it is not one. */
export function readWavInfo(buf: Buffer): WavInfo | undefined {
  if (buf.length < 12 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") return undefined;
  let off = 12;
  while (off + 8 <= buf.length) {
    const id = buf.toString("ascii", off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === "fmt " && off + 24 <= buf.length) {
      return { format: buf.readUInt16LE(off + 8), channels: buf.readUInt16LE(off + 10), sampleRate: buf.readUInt32LE(off + 12), bits: buf.readUInt16LE(off + 22) };
    }
    off += 8 + size + (size % 2);
  }
  return undefined;
}

/** A WAV the timecode track plays: PCM 44.1 kHz 16-bit. */
export function isMa3Wav(info: WavInfo | undefined, channels?: 1 | 2): boolean {
  return !!info && info.format === 1 && info.sampleRate === 44100 && info.bits === 16 && (channels === undefined || info.channels === channels);
}

/** A file name the console's Import takes: no quotes or path characters. */
export function soundFileName(source: string, mono: boolean): string {
  const base = path.basename(source, path.extname(source)).replace(/ł/g, "l").replace(/Ł/g, "L").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 60) || "sound";
  return `${base}${mono ? "_mono" : ""}.wav`;
}

export function ffmpegArgs(input: string, output: string, mono: boolean): string[] {
  return ["-y", "-hide_banner", "-loglevel", "error", "-i", input, "-vn", "-ar", "44100", "-ac", mono ? "1" : "2", "-c:a", "pcm_s16le", output];
}

export async function runFfmpeg(args: string[], env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const exe = env.GMA3_FFMPEG || "ffmpeg";
  await new Promise<void>((resolve, reject) => {
    const p = spawn(exe, args, { windowsHide: true });
    let err = "";
    p.stderr.on("data", (d) => (err += String(d)));
    p.on("error", (e) => reject(new Error(`ffmpeg could not be started (${exe}): ${e.message}; install it or set GMA3_FFMPEG`)));
    p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg failed (exit ${code}): ${err.trim().slice(0, 500)}`))));
  });
}

export interface PoolSound {
  no: number;
  name: string;
  bytes?: number;
  duration?: number;
}

/** The Sounds pool with sizes and durations. */
export async function readSoundPool(bridge: Gma3Bridge, t: number): Promise<PoolSound[]> {
  // FileSize is rounded to whole MB ("33MB"); MemoryFootprint is the exact byte count (live 2026-12-08).
  const res = (await bridge.request("children", { ref: "ShowData.MediaPools.Sounds", fields: ["No", "FileSize", "MemoryFootprint", "Duration"], limit: 2000 }, t)) as { items?: Array<{ name?: string; index?: number; fields?: Record<string, unknown> }> };
  return (res.items ?? []).map((it) => ({
    no: Number(it.fields?.No ?? it.index),
    name: String(it.name ?? ""),
    bytes: parseFileSize(it.fields?.FileSize) === 0 ? 0 : (parseFileSize(it.fields?.MemoryFootprint) ?? parseFileSize(it.fields?.FileSize)),
    duration: parseDuration(it.fields?.Duration),
  }));
}

export interface ImportSoundArgs {
  file: string;
  sound: number;
  name?: string;
  channels?: "auto" | "stereo" | "mono";
  replace?: boolean;
  timecode_track?: string;
  cue_start?: { sequence: number; cue?: number };
  exclusive?: boolean;
  preview?: boolean;
}

type Step = { name: string; status: "succeeded" | "failed" | "skipped" | "unknown"; detail?: unknown; error?: string };

/** Probe, convert, check the pool limit, import (with the fallback form), read back, optionally place it. */
export async function importSound(bridge: Gma3Bridge, invoke: Invoke | undefined, a: ImportSoundArgs, t: number, env: NodeJS.ProcessEnv = process.env): Promise<{ result: Record<string, unknown>; isError: boolean }> {
  const operation = "import_sound";
  const steps: Step[] = [];
  const done = (outcome: string, summary: string, extra: Record<string, unknown> = {}) => ({ result: { operation, outcome, summary, steps, ...extra }, isError: outcome !== "succeeded" && outcome !== "preview" });
  if (!a.preview && a.exclusive !== true) return done("failed", "exclusive must be true: the import changes the show (Sounds pool) and nobody else may import meanwhile");
  if (!Number.isInteger(a.sound) || a.sound < 1 || a.sound > 9999) return done("failed", "sound must be a pool number 1-9999");
  if (!fs.existsSync(a.file)) return done("failed", `${a.file} does not exist`);

  // 1. What the file is.
  const head = Buffer.alloc(4096);
  const fd = fs.openSync(a.file, "r");
  try {
    fs.readSync(fd, head, 0, head.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  const info = readWavInfo(head);
  const srcBytes = fs.statSync(a.file).size;
  steps.push({ name: "probe", status: "succeeded", detail: { file: a.file, bytes: srcBytes, wav: info ?? null } });

  // 2. The pool: the slot and the space left.
  let pool: PoolSound[];
  try {
    pool = await readSoundPool(bridge, t);
  } catch (err) {
    steps.push({ name: "read_pool", status: "failed", error: (err as Error).message });
    return done("failed", "the Sounds pool could not be read; nothing was imported");
  }
  const existing = pool.find((s) => s.no === a.sound);
  const others = pool.filter((s) => s.no !== a.sound);
  const unknownSize = others.filter((s) => s.bytes === undefined).map((s) => s.no);
  const used = others.reduce((n, s) => n + (s.bytes ?? 0), 0);
  steps.push({ name: "read_pool", status: "succeeded", detail: { sounds: pool.map((s) => ({ no: s.no, name: s.name, mb: s.bytes !== undefined ? Math.round((s.bytes / 1048576) * 10) / 10 : null, duration: s.duration ?? null })), usedMb: Math.round((used / 1048576) * 10) / 10, limitMb: 100 } });
  if (existing && !a.replace) return done("failed", `Sound ${a.sound} exists ("${existing.name}"); give replace: true to delete and re-import it, or another number`);
  if (unknownSize.length) return done("failed", `the size of Sound ${unknownSize.join(", ")} could not be read, so whether the file fits the 100 MB pool limit is unknown; nothing was imported`);

  // 3. The WAV to import: as is when it already is 44.1 kHz/16-bit PCM in the wanted channels, else converted.
  const free = SOUND_POOL_LIMIT - used;
  const want = a.channels ?? "auto";
  const durationGuess = info && info.format === 1 && info.sampleRate ? srcBytes / (info.sampleRate * info.channels * (info.bits / 8)) : undefined;
  const wavBytes = (mono: boolean, seconds: number | undefined) => (seconds === undefined ? undefined : Math.round(seconds * 44100 * (mono ? 1 : 2) * 2 + 44));
  const dir = soundsDir(env);
  let mono = want === "mono";
  let convert = !isMa3Wav(info, want === "auto" ? undefined : want === "mono" ? 1 : 2);
  if (!convert && info) mono = info.channels === 1;
  // Stereo first; mono when stereo does not fit (auto).
  let seconds = durationGuess;
  if (convert && a.preview && seconds === undefined) {
    return done("preview", "preview: the file needs a conversion (its length is known only after it)", { plan: { convert: ffmpegArgs(a.file, path.join(dir, soundFileName(a.file, mono)), mono), freeMb: Math.round(free / 104857.6) / 10 } });
  }
  let out = convert ? path.join(dir, soundFileName(a.file, mono)) : a.file;
  if (convert) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      await runFfmpeg(ffmpegArgs(a.file, out, mono), env);
    } catch (err) {
      steps.push({ name: "convert", status: "failed", error: (err as Error).message });
      return done("failed", "the conversion to WAV 44.1 kHz/16-bit failed; nothing was imported");
    }
    const outInfo = readWavInfo(fs.readFileSync(out).subarray(0, 4096));
    seconds = outInfo ? fs.statSync(out).size / (44100 * outInfo.channels * 2) : undefined;
    steps.push({ name: "convert", status: "succeeded", detail: { output: out, bytes: fs.statSync(out).size, channels: mono ? 1 : 2 } });
  }
  let size = convert ? fs.statSync(out).size : srcBytes;
  if (size > free && want === "auto" && !mono) {
    const monoBytes = wavBytes(true, seconds);
    if (monoBytes !== undefined && monoBytes <= free) {
      mono = true;
      const monoOut = path.join(dir, soundFileName(a.file, true));
      try {
        fs.mkdirSync(dir, { recursive: true });
        await runFfmpeg(ffmpegArgs(a.file, monoOut, true), env);
      } catch (err) {
        steps.push({ name: "convert_mono", status: "failed", error: (err as Error).message });
        return done("failed", "stereo does not fit the pool and the mono conversion failed; nothing was imported");
      }
      if (convert && out !== monoOut) fs.rmSync(out, { force: true });
      out = monoOut;
      convert = true;
      size = fs.statSync(out).size;
      steps.push({ name: "convert_mono", status: "succeeded", detail: { output: out, bytes: size, reason: "stereo does not fit the 100 MB pool limit" } });
    }
  }
  if (size > free) {
    // A file this call converted is not left behind in the sounds folder.
    if (convert) fs.rmSync(out, { force: true });
    const monoBytes = mono ? size : wavBytes(true, seconds);
    const monoHint = mono ? "it is already mono" : monoBytes !== undefined ? (monoBytes <= free ? 'channels "mono" fits' : `mono would still need ${Math.round((monoBytes / 1048576) * 10) / 10} MB`) : 'try channels "mono"';
    const big = [...others].sort((x, y) => (y.bytes ?? 0) - (x.bytes ?? 0)).slice(0, 5).map((s) => `Sound ${s.no} "${s.name}" ${Math.round(((s.bytes ?? 0) / 1048576) * 10) / 10} MB`);
    return done("failed", `the file has ${Math.round((size / 1048576) * 10) / 10} MB but the Sounds pool has ${Math.round((free / 1048576) * 10) / 10} MB left of its 100 MB limit: the console would create an EMPTY sound. Delete or replace sounds (${big.join(", ")}); ${monoHint}`);
  }
  // The console imports from its sounds folder.
  if (path.resolve(path.dirname(out)).toLowerCase() !== path.resolve(dir).toLowerCase()) {
    const target = path.join(dir, soundFileName(out, false));
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(out, target);
    steps.push({ name: "copy_to_library", status: "succeeded", detail: { from: out, to: target } });
    out = target;
  }
  const fileName = path.basename(out);
  const commands = {
    remove: existing ? `Delete Sound ${a.sound} /NoConfirmation` : undefined,
    library: `Import Sound Library "${fileName}" At Sound ${a.sound} /NoConfirmation`,
    file: `Import Sound ${a.sound} /File "${fileName}" /Path "${dir.replace(/\\/g, "/")}" /NoConfirmation`,
    label: a.name ? `Label Sound ${a.sound} "${a.name.replace(/"/g, "'")}"` : undefined,
  };
  if (a.preview) return done("preview", `preview: ${fileName} (${Math.round((size / 1048576) * 10) / 10} MB) fits; nothing was imported`, { plan: commands });

  // 4. Import, the fallback form when the first one left no sound, then read back.
  const cmd = async (name: string, command: string) => {
    try {
      const r = await bridge.request("cmd", { command }, t);
      steps.push({ name, status: "succeeded", detail: { command, reply: r } });
      return true;
    } catch (err) {
      steps.push({ name, status: "failed", detail: { command }, error: (err as Error).message });
      return false;
    }
  };
  const readSound = async () => (await readSoundPool(bridge, t)).find((s) => s.no === a.sound);
  if (commands.remove && !(await cmd("delete_existing", commands.remove))) return done("failed", `Sound ${a.sound} could not be deleted before the re-import`);
  await cmd("import", commands.library);
  let got = await readSound().catch(() => undefined);
  if (!got) {
    await cmd("import_fallback", commands.file);
    got = await readSound().catch(() => undefined);
  }
  if (!got) return done("failed", `Sound ${a.sound} does not exist after both import forms`);
  const empty = !got.bytes || !got.duration;
  steps.push({ name: "read_back", status: empty ? "failed" : "succeeded", detail: got });
  if (empty) return done("failed", `Sound ${a.sound} was created EMPTY (FileSize ${got.bytes ?? "?"} B, Duration ${got.duration ?? "?"}): the console did not take the file (the 100 MB pool limit, or an unreadable file). Delete it and import a smaller (mono) file`, { sound: got });
  if (commands.label) await cmd("label", commands.label);

  // 5. Where the music starts.
  if (a.timecode_track) {
    const m = a.timecode_track.match(/^\s*(\d+)\.(\d+)\.(\d+)\s*$/);
    if (!m) return done("failed", `timecode_track must be "<timecode>.<group>.<track>" (e.g. "1.1.3"); the sound was imported`, { sound: got });
    const ok1 = await cmd("store_track", `Store Timecode ${m[1]}.${m[2]}.${m[3]} /NoConfirmation`);
    const ok2 = ok1 && (await cmd("assign_track", `Assign Sound ${a.sound} At Timecode ${m[1]}.${m[2]}.${m[3]}`));
    if (!ok2) return done("partial", "the sound was imported but not assigned to the timecode track", { sound: got });
  }
  if (a.cue_start) {
    if (!invoke) return done("partial", "the sound was imported; the cue commands need the tool registry", { sound: got });
    const r = await placeCueStart(invoke, a.sound, a.cue_start.sequence, a.cue_start.cue ?? 1);
    steps.push(...r.steps);
    if (!r.ok) return done("partial", "the sound was imported but the cue commands were not all set", { sound: got });
  }
  return done("succeeded", `Sound ${a.sound} "${got.name}" imported: ${Math.round(((got.bytes ?? 0) / 1048576) * 10) / 10} MB, ${got.duration} s${mono ? ", mono" : ""}`, { sound: got, file: out });
}

/** Go+ Sound n in the first cue's Part 0 command, Off Sound n in the OffCue's (gma3_set_property with the OffCue alias). */
export async function placeCueStart(invoke: Invoke, sound: number, sequence: number, cue: number): Promise<{ ok: boolean; steps: Step[] }> {
  const steps: Step[] = [];
  let ok = true;
  for (const [name, ref, value] of [
    ["cue_command", `Sequence ${sequence} Cue ${cue} Part 0`, `Go+ Sound ${sound}`],
    ["offcue_command", `Sequence ${sequence} OffCue Part 0`, `Off Sound ${sound}`],
  ] as const) {
    const r = await invoke("gma3_set_property", { ref, property: "Command", value });
    const readBack = typeof r.result === "object" && r.result ? (r.result as { value?: unknown }).value : undefined;
    const good = !r.isError && String(readBack ?? value).trim() === value;
    if (!good) ok = false;
    steps.push({ name, status: good ? "succeeded" : "failed", detail: { ref, value, readBack: readBack ?? null }, ...(good ? {} : { error: r.text.slice(0, 300) }) });
  }
  return { ok, steps };
}

export const registerSoundTools: RegisterTools = (server, ctx) => {
  server.registerTool(
    "gma3_import_sound",
    {
      title: "Import a song into the Sounds pool",
      description:
        "Import an audio file (mp3, wav, ...) as Sound <sound> for a timecode show: converted to WAV 44.1 kHz/16-bit with ffmpeg when needed (MP3 stays silent on a timecode track on onPC 2.5.1), written to gma3_library/media/sounds (GMA3_LIBRARY_DIR). " +
        "The Sounds pool is read first: its 100 MB limit for all sounds is checked, because an import over it creates an EMPTY sound without an error; channels \"auto\" (default) converts to mono when stereo does not fit. " +
        "Then Import Sound Library ... At Sound n, and when that left no sound the form Import Sound n /File /Path; the sound is read back (an empty one is a failure). " +
        "timecode_track \"<tc>.<group>.<track>\" stores that track and assigns the sound to it; cue_start {sequence, cue (default 1)} writes Go+ Sound n into the cue's Part 0 command and Off Sound n into the OffCue (for a silent track; a seek then does not move the music). " +
        "An existing Sound n is refused unless replace: true (deleted, then imported). preview: true checks the pool and returns the commands. Requires exclusive: true.",
      inputSchema: {
        file: z.string().describe("Path of the audio file on this computer"),
        sound: z.number().int().min(1).max(9999).describe("Sound pool number"),
        name: z.string().optional().describe("Label of the sound"),
        channels: z.enum(["auto", "stereo", "mono"]).optional().describe("auto (default): stereo, mono when stereo does not fit the pool"),
        replace: z.boolean().optional(),
        timecode_track: z.string().optional().describe('Assign to this timecode track, e.g. "1.1.3"'),
        cue_start: z.object({ sequence: z.number().int(), cue: z.number().optional() }).optional().describe("Start with Go+ Sound n in this cue, Off Sound n in the OffCue"),
        exclusive: z.boolean().optional(),
        preview: z.boolean().optional(),
      },
    },
    async (args) => {
      try {
        const { result, isError } = await ctx.mutations.run(() => importSound(ctx.bridge, undefined, { ...(args as ImportSoundArgs), cue_start: undefined }, ctx.requestTimeoutMs));
        // The cue commands go through gma3_set_property (its own lock), after the import's span.
        if (!isError && args.cue_start && !args.preview && ctx.invoke) {
          const r = await placeCueStart(ctx.invoke, args.sound, args.cue_start.sequence, args.cue_start.cue ?? 1);
          (result.steps as Step[]).push(...r.steps);
          if (!r.ok) {
            result.outcome = "partial";
            result.summary = `${result.summary}; the cue commands were not all set`;
            return { ...json(result), isError: true };
          }
        }
        return { ...json(result), ...(isError ? { isError: true } : {}) };
      } catch (err) {
        return { ...json({ operation: "import_sound", outcome: "failed", error: (err as Error).message }), isError: true };
      }
    },
  );
};
