/**
 * gma3_gdtf_update: bring a fixture type in the show up to the newest GDTF file in a folder (one check per call; a
 * scheduler or `gma3 run` loop calls it repeatedly to "watch" the folder).
 *
 *   1. the newest *.gdtf in folder (by modification time) against the state file (the last file this tool imported for
 *      that type: name, size, mtime); unchanged -> nothing to do;
 *   2. gma3_patch_library_add (the file into the user library), gma3_patch_import (allow_duplicate: the same GDTF
 *      name is already in the show), with the import's isolation check that tolerates appended attribute definitions;
 *   3. the fixtures of the old type move to the new one: gma3_patch_retype (keeps everything) when the channels match,
 *      else gma3_patch_replace_type (same FIDs, addresses, names, 3D poses; groups/presets/cues lose their values);
 *   4. optionally gma3_patch_remove_type of the old type; the state file is updated.
 * Folder, type and mode are arguments: nothing is assumed about a fixture model.
 */
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { Gma3Bridge } from "../bridge.js";
import type { Invoke, InvokeResult } from "../registry.js";
import { json, type RegisterTools } from "./context.js";

export interface GdtfState {
  [typeName: string]: { file: string; size: number; mtimeMs: number; importedAt: string; typeNo?: number };
}

export function newestGdtf(folder: string, pattern?: string): { file: string; path: string; size: number; mtimeMs: number } | undefined {
  if (!fs.existsSync(folder)) throw new Error(`folder ${folder} does not exist`);
  const re = pattern ? new RegExp(pattern, "i") : undefined;
  const files = fs
    .readdirSync(folder)
    .filter((f) => /\.gdtf$/i.test(f) && (!re || re.test(f)))
    .map((f) => {
      const p = path.join(folder, f);
      const st = fs.statSync(p);
      return { file: f, path: p, size: st.size, mtimeMs: st.mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  return files[0];
}

export const stateFileOf = (folder: string, stateFile?: string) => stateFile ?? path.join(folder, ".gma3-gdtf-state.json");

export function readState(file: string): GdtfState {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as GdtfState;
  } catch {
    return {};
  }
}

const ok = (r: InvokeResult) => !r.isError && (typeof r.result !== "object" || r.result === null || !("outcome" in r.result) || r.result.outcome === "succeeded");

export interface GdtfUpdateArgs {
  folder: string;
  type: string;
  mode?: string;
  pattern?: string;
  state_file?: string;
  remove_old_type?: boolean;
  force?: boolean;
  exclusive?: boolean;
  preview?: boolean;
}

export async function gdtfUpdate(bridge: Gma3Bridge, invoke: Invoke, a: GdtfUpdateArgs, t: number) {
  const operation = "gdtf_update";
  const steps: Array<Record<string, unknown>> = [];
  const done = (outcome: string, summary: string, extra: Record<string, unknown> = {}) => ({ result: { operation, outcome, summary, steps, ...extra }, isError: outcome === "failed" || outcome === "partial" });
  if (!a.preview && a.exclusive !== true) return done("failed", "exclusive must be true: the update imports a type and changes the patch (no undo)");
  const newest = newestGdtf(a.folder, a.pattern);
  if (!newest) return done("failed", `no .gdtf file in ${a.folder}${a.pattern ? ` matching ${a.pattern}` : ""}`);
  const stateFile = stateFileOf(a.folder, a.state_file);
  const state = readState(stateFile);
  const last = state[a.type];
  if (!a.force && last && last.file === newest.file && last.size === newest.size && Math.abs(last.mtimeMs - newest.mtimeMs) < 1) {
    return done("unchanged", `${newest.file} is the file imported last for ${a.type} (${last.importedAt}); nothing to do`, { newest });
  }
  // The type in the show and its fixtures.
  const types = (await bridge.request("patch.types", {}, t)) as { types?: Array<{ no?: number; name?: string; modes?: Array<{ name?: string }> }> };
  const old = (types.types ?? []).filter((x) => String(x.name ?? "").toLowerCase() === a.type.toLowerCase() || String(x.no) === a.type);
  if (!old.length) return done("failed", `no fixture type ${a.type} in the show (gma3_patch_types lists them)`);
  const oldType = old[old.length - 1];
  const list = (await bridge.request("patch.list", { limit: 2000 }, t)) as { fixtures?: Array<{ fid?: number | string; type?: string; mode?: string }> };
  const isOld = (ty: string | undefined) => String(ty ?? "").replace(/^\d+\s+/, "").toLowerCase() === String(oldType.name ?? "").toLowerCase() && String(ty ?? "").startsWith(`${oldType.no} `);
  const fixtures = (list.fixtures ?? []).filter((f) => typeof f.fid === "number" && isOld(f.type));
  const modes = [...new Set(fixtures.map((f) => String(f.mode ?? "").replace(/^\d+\s+/, "")))];
  const mode = a.mode ?? (modes.length === 1 ? modes[0] : undefined);
  steps.push({ name: "check", status: "succeeded", newest: newest.file, oldType: { no: oldType.no, name: oldType.name }, fixtures: fixtures.map((f) => f.fid), modes });
  if (fixtures.length && !mode) return done("failed", `the fixtures of ${a.type} use several modes (${modes.join(", ")}); give mode`);
  const plan = ["gma3_patch_library_add", "gma3_patch_import", ...(fixtures.length ? ["gma3_patch_retype (or gma3_patch_replace_type)"] : []), ...(a.remove_old_type ? ["gma3_patch_remove_type"] : [])];
  if (a.preview) return done("preview", `${newest.file} is new for ${a.type}: ${fixtures.length} fixture(s) would move to it`, { newest, plan });

  const add = await invoke("gma3_patch_library_add", { path: newest.path, replace: true });
  steps.push({ name: "library_add", ok: ok(add), result: add.result });
  if (!ok(add)) return done("failed", "the file could not be added to the user library; nothing was imported");
  const imp = await invoke("gma3_patch_import", { file: newest.file, allow_duplicate: true, exclusive: true });
  steps.push({ name: "import", ok: ok(imp), result: imp.result });
  if (!ok(imp)) return done("failed", "the import did not succeed; the fixtures keep the old type");
  const newNo = (imp.result as { type?: { no?: number } })?.type?.no;
  if (newNo === undefined) return done("partial", "imported, but the new type's number was not reported; retype the fixtures by hand (gma3_patch_retype)");
  if (fixtures.length) {
    const fids = fixtures.map((f) => Number(f.fid));
    const re = await invoke("gma3_patch_retype", { fixtures: fids, type: newNo, exclusive: true });
    steps.push({ name: "retype", ok: ok(re), result: re.result });
    if (!ok(re)) {
      // Other channels or mode names: remove and add again at the same places.
      const rp = await invoke("gma3_patch_replace_type", { fids, type: newNo, mode, exclusive: true });
      steps.push({ name: "replace_type", ok: ok(rp), result: rp.result });
      if (!ok(rp)) return done("partial", "the new type is imported but the fixtures were not all moved to it; see the steps");
    }
  }
  if (a.remove_old_type) {
    const rm = await invoke("gma3_patch_remove_type", { type: oldType.no, exclusive: true });
    steps.push({ name: "remove_old_type", ok: ok(rm), result: rm.result });
  }
  state[a.type] = { file: newest.file, size: newest.size, mtimeMs: newest.mtimeMs, importedAt: new Date().toISOString(), typeNo: newNo };
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2) + "\n", "utf8");
  return done("succeeded", `${newest.file} imported as type ${newNo}; ${fixtures.length} fixture(s) moved to it${a.remove_old_type ? ", the old type removed" : ""}. Groups, presets and cues: check them (a replace removes the fixtures' values)`, { newType: newNo });
}

export const registerGdtfUpdateTools: RegisterTools = (server, ctx) => {
  server.registerTool(
    "gma3_gdtf_update",
    {
      title: "Update a fixture type from the newest GDTF in a folder",
      description:
        "One check of a folder of GDTF builds: when the newest .gdtf (pattern: a regex on file names) differs from the one this tool imported last for type (a state file in the folder), it is added to the user library, imported (allow_duplicate), and the fixtures of the old type move to it with gma3_patch_retype, or gma3_patch_replace_type (same FIDs, addresses, names, 3D poses) when the channels differ; remove_old_type then deletes the old type. " +
        "Every step is that tool's patch session with its isolation check and read-back; a failed step stops the rest. Call it again to watch the folder (a scheduler or gma3 run). preview: true reports what would happen. Requires exclusive: true. NO UNDO.",
      inputSchema: {
        folder: z.string(),
        type: z.string().describe("The fixture type in the show (name or number)"),
        mode: z.string().optional().describe("DMX mode for a replace (default: the one mode the fixtures use)"),
        pattern: z.string().optional(),
        state_file: z.string().optional(),
        remove_old_type: z.boolean().optional(),
        force: z.boolean().optional(),
        exclusive: z.boolean().optional(),
        preview: z.boolean().optional(),
      },
    },
    async (args) => {
      try {
        if (!ctx.invoke) throw new Error("no tool registry");
        const { result, isError } = await gdtfUpdate(ctx.bridge, ctx.invoke, args, ctx.requestTimeoutMs);
        return { ...json(result), ...(isError ? { isError: true } : {}) };
      } catch (err) {
        return { ...json({ operation: "gdtf_update", outcome: "failed", error: (err as Error).message }), isError: true };
      }
    },
  );
};
