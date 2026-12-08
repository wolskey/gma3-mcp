/**
 * Read-only diagnostics for the things that went wrong silently on onPC 2.5.1 (live 2026-12-04..08):
 *
 *   gma3_audio_status  why a show is silent: the station's audio output (AudioOutDeviceName; None = silent, and it
 *                      resets to None after an onPC restart), whether that device exists in Windows, the sound masters
 *                      (SoundOut 0 = silent), every sound with its size, duration and fader, the pool's 100 MB limit,
 *                      empty sounds (an import over the limit), and each timecode's source (internal = -2).
 *   gma3_preflight     what blocks a save or a patch session: an open dialog (SaveShow refuses), the command line not at
 *                      Root or an open patch copy (a session left open: ChangeDestination Root at the console keeps it),
 *                      a playing timecode, programmer content left in the Normal programmer. It only reports; it
 *                      never closes a window or changes anything.
 */
import { spawn } from "node:child_process";
import type { Gma3Bridge } from "../bridge.js";
import { json, type RegisterTools } from "./context.js";
import { SOUND_POOL_LIMIT, readSoundPool } from "./sound.js";
import { tcSlotOf } from "./timecode.js";

/** "<Głośniki (Stanmore Bluetooth)>" with broken encoding -> the comparable ASCII words ("stanmore bluetooth"). */
export function deviceKey(name: string): string {
  const inner = name.replace(/^<|>$/g, "");
  const paren = inner.match(/\(([^)]*)\)/)?.[1] ?? inner;
  return paren.normalize("NFKD").replace(/[^\x20-\x7e]/g, " ").replace(/[^A-Za-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
}

export function matchDevice(console: string, endpoints: Array<{ name: string; status?: string }>): { name: string; status?: string } | undefined {
  const key = deviceKey(console);
  if (!key) return undefined;
  return endpoints.find((e) => deviceKey(e.name) === key || e.name.toLowerCase().includes(key));
}

/** Windows audio endpoints (Get-PnpDevice -Class AudioEndpoint), or null off Windows / on failure. */
export async function windowsAudioEndpoints(): Promise<Array<{ name: string; status?: string }> | null> {
  if (process.platform !== "win32") return null;
  const script = "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-PnpDevice -Class AudioEndpoint -PresentOnly | Select-Object FriendlyName,Status | ConvertTo-Json -Compress";
  return new Promise((resolve) => {
    const p = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true });
    let out = "";
    p.stdout.on("data", (d) => (out += String(d)));
    p.on("error", () => resolve(null));
    p.on("close", () => {
      try {
        const v = JSON.parse(out || "[]");
        const list = Array.isArray(v) ? v : [v];
        resolve(list.map((x: { FriendlyName?: string; Status?: string }) => ({ name: String(x.FriendlyName ?? ""), status: x.Status })));
      } catch {
        resolve(null);
      }
    });
  });
}

const num = (v: unknown) => {
  const n = Number(String(v ?? "").replace(/[^\d.-]/g, ""));
  return Number.isFinite(n) ? n : undefined;
};

export async function audioStatus(bridge: Gma3Bridge, t: number, endpoints?: Array<{ name: string; status?: string }> | null) {
  const warnings: string[] = [];
  const local = (await bridge.request("object", { ref: "Root.StationSettings.LocalSettings" }, t)) as { properties?: Record<string, unknown> };
  const props = Object.fromEntries(Object.entries(local.properties ?? {}).map(([k, v]) => [k.toUpperCase(), v]));
  const device = String(props.AUDIOOUTDEVICENAME ?? "");
  if (!device || /^none$/i.test(device)) warnings.push("the station's audio output is None: nothing is heard. Choose the device in Menu > Settings > Local Settings (it resets to None after an onPC restart)");
  const eps = endpoints === undefined ? await windowsAudioEndpoints() : endpoints;
  const match = eps && device && !/^none$/i.test(device) ? matchDevice(device, eps) : undefined;
  if (eps && device && !/^none$/i.test(device) && !match) warnings.push(`the output device ${JSON.stringify(device)} is not among Windows' audio endpoints (a Bluetooth speaker not connected?)`);
  if (match && match.status && match.status !== "OK") warnings.push(`Windows reports the output device ${match.name} as ${match.status}`);

  const grand = (await bridge.request("children", { ref: "ShowData.Masters.Grand", fields: ["NormedValue"] }, t)) as { items?: Array<{ name?: string; fields?: Record<string, unknown> }> };
  const masters = Object.fromEntries((grand.items ?? []).filter((m) => /^Sound/i.test(String(m.name))).map((m) => [String(m.name), num(m.fields?.NormedValue) ?? null]));
  if (masters.SoundOut === 0) warnings.push("the grand master SoundOut is at 0");

  const sounds = await readSoundPool(bridge, t);
  const used = sounds.reduce((n, s) => n + (s.bytes ?? 0), 0);
  const empty = sounds.filter((s) => !s.bytes || !s.duration);
  for (const s of empty) warnings.push(`Sound ${s.no} "${s.name}" is EMPTY (size ${s.bytes ?? "?"} B, duration ${s.duration ?? "?"}): an import over the 100 MB pool limit; delete it and import a smaller file`);
  if (used > SOUND_POOL_LIMIT) warnings.push(`the Sounds pool holds ${Math.round(used / 1048576)} MB, over its 100 MB limit`);

  let timecodes: Array<Record<string, unknown>> = [];
  try {
    const tc = (await bridge.request("objects", { ref: "Timecode 1 Thru 9999", fields: ["TCSlot", "Name"], limit: 500 }, t)) as { items?: Array<{ name?: string; index?: number; fields?: Record<string, unknown> }> };
    timecodes = (tc.items ?? []).map((x) => ({ timecode: x.index, name: x.name, source: tcSlotOf(x.fields?.TCSlot) }));
    for (const x of timecodes) if ((x.source as { source?: string } | null)?.source !== "internal") warnings.push(`Timecode ${x.timecode} "${x.name}" does not run on internal time (TCSlot -2): it plays only from its timecode slot`);
  } catch {
    // no timecodes, or the range cannot be read: not an audio problem by itself
  }
  return {
    output: { device, windowsDevice: match ?? null, windowsEndpoints: eps ?? "not available (not Windows or PowerShell failed)" },
    masters,
    sounds: sounds.map((s) => ({ ...s, mb: s.bytes !== undefined ? Math.round((s.bytes / 1048576) * 10) / 10 : null })),
    pool: { usedMb: Math.round((used / 1048576) * 10) / 10, limitMb: 100, freeMb: Math.round(((SOUND_POOL_LIMIT - used) / 1048576) * 10) / 10 },
    timecodes,
    ok: warnings.length === 0,
    warnings,
    notes: ["MP3 on a timecode track stays silent on onPC 2.5.1: use WAV 44.1 kHz/16-bit (gma3_import_sound)", "a sound's ElapsedTime stays empty while it plays from a timecode: whether it is heard is for the operator to judge"],
  };
}

export async function preflight(bridge: Gma3Bridge, t: number) {
  const blockers: string[] = [];
  const notes: string[] = [];
  const state = (await bridge.request("patch.state", {}, t).catch((e: Error) => ({ error: e.message }))) as { destination?: string; copyOpen?: boolean; modal?: { name?: string; title?: string; class?: string } | false | null; error?: string };
  const files = (await bridge.request("show.files", {}, t).catch((e: Error) => ({ error: e.message }))) as { current?: string; modal?: { title?: string; name?: string; text?: string } | false; modalKnown?: boolean; modalError?: string; error?: string };
  const modal = (files.modal || state.modal) as { title?: string; name?: string; class?: string; text?: string } | undefined | false;
  if (modal) blockers.push(`a dialog is open on the console: ${modal.title ?? modal.name ?? modal.class} — SaveShow and the patch tools refuse; close it at the console (this tool never closes windows)`);
  if (files.modalKnown === false) notes.push(`whether a dialog is open could not be read (${files.modalError ?? "unknown"})`);
  if (state.copyOpen) blockers.push("the patch copy is open (a patch session was left open, or the Patch menu is open): the patch tools refuse; at the console Save and Exit / Discard the Patch menu, or type ChangeDestination Root to keep the copy");
  if (state.destination && state.destination !== "Root") blockers.push(`the command line destination is ${state.destination}, not Root (ChangeDestination Root at the console)`);
  if (state.error) notes.push(`patch state unreadable: ${state.error}`);
  const prog = (await bridge.request("programmer", { scope: "all", limit: 5 }, t).catch((e: Error) => ({ error: e.message }))) as { total?: number; environment?: string; rows?: Array<{ fixture?: string; attribute?: string }>; error?: string };
  if (typeof prog.total === "number" && prog.total > 0) notes.push(`the ${prog.environment ?? "Normal"} programmer holds ${prog.total} value(s) (e.g. ${(prog.rows ?? []).slice(0, 3).map((r) => `${r.fixture} ${r.attribute}`).join(", ")}): they override playback on the output and a Store would take them; Clear when they are leftovers`);
  let playingTimecodes: unknown[] = [];
  try {
    const tc = (await bridge.request("objects", { ref: "Timecode 1 Thru 9999", fields: ["Name", "Playing"], limit: 500 }, t)) as { items?: Array<{ name?: string; index?: number; fields?: Record<string, unknown> }> };
    playingTimecodes = (tc.items ?? []).filter((x) => /^(yes|on|true|1)$/i.test(String(x.fields?.Playing ?? ""))).map((x) => ({ timecode: x.index, name: x.name }));
    if (playingTimecodes.length) notes.push(`a timecode is playing (${playingTimecodes.map((x) => (x as { name?: string }).name).join(", ")}): building or shifting it is refused; ask the operator before stopping it`);
  } catch {
    // not readable: no statement
  }
  return { show: files.current ?? null, readyToSave: !blockers.length, blockers, notes, patch: { destination: state.destination ?? null, copyOpen: state.copyOpen ?? null }, modal: modal || null, programmerValues: prog.total ?? null, playingTimecodes };
}

export const registerDiagnosticTools: RegisterTools = (server, ctx) => {
  server.registerTool(
    "gma3_audio_status",
    {
      title: "Why the show is silent",
      description:
        "Read-only audio diagnostics: the station's audio output device (None = silent; it resets after an onPC restart) and whether Windows has that device, the sound grand masters (SoundOut), every sound with size, duration and fader, the Sounds pool against its 100 MB limit, EMPTY sounds (an import over the limit leaves Duration 0 / FileSize 0B without an error), and each timecode's source (internal = TCSlot -2). warnings name each problem and its fix.",
      inputSchema: {},
    },
    async () => {
      try {
        return json(await audioStatus(ctx.bridge, ctx.requestTimeoutMs));
      } catch (err) {
        return { ...json({ error: (err as Error).message }), isError: true };
      }
    },
  );
  server.registerTool(
    "gma3_preflight",
    {
      title: "What blocks saving or patching now",
      description:
        "Read-only report before gma3_save_show or a patch session: an open dialog (SaveShow refuses; e.g. a settings pop-up), an open patch copy or a command line not at Root, values left in the programmer, a playing timecode. It only reports and never closes a window, clears or stops anything: closing the operator's windows is the operator's call.",
      inputSchema: {},
    },
    async () => {
      try {
        return json(await preflight(ctx.bridge, ctx.requestTimeoutMs));
      } catch (err) {
        return { ...json({ error: (err as Error).message }), isError: true };
      }
    },
  );
};

