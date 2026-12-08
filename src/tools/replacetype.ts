/**
 * gma3_patch_replace_type: fixtures to another fixture type IN PLACE when gma3_patch_retype refuses (other channels,
 * other mode names): remove them, add the new type at the same FIDs, DMX addresses and names, and put every fixture
 * back at its 3D position, rotation and mesh mirroring (live 2026-12-06: one GDTF revision with other channels, a grandMA2 library type -> its GDTF).
 *
 * The steps are the structured tools, each with its own session, isolation check and read-back:
 *   read (patch.list + positions) -> gma3_patch_remove -> gma3_patch_add (one per fixture, its old address) ->
 *   gma3_place_fixtures (the saved poses).
 * Removing a fixture removes its values from groups, presets and cues (the console's references): rebuild them after.
 * A step that fails stops the rest; the result lists what was done and the previous rows for a manual restore.
 */
import { z } from "zod";
import type { Gma3Bridge } from "../bridge.js";
import type { Invoke, InvokeResult } from "../registry.js";
import { json, type RegisterTools } from "./context.js";
import { listFids, type FixtureRow } from "./patch.js";
import { readPoses, type FixturePose } from "./positions.js";

export interface ReplaceTypeArgs {
  fids: number[];
  type: string | number;
  mode: string | number;
  stage?: string;
  keep_names?: boolean;
  keep_positions?: boolean;
  exclusive?: boolean;
  preview?: boolean;
}

/** "1.001" from a patch text ("1.001", "1.1"); undefined for unpatched or several breaks. */
export function singleAddress(patch: string | undefined): string | undefined {
  const s = String(patch ?? "").trim();
  if (!s || s === "," || s.includes(",")) return undefined;
  const m = s.match(/^(\d+)\.(\d+)$/);
  return m ? `${Number(m[1])}.${String(Number(m[2])).padStart(3, "0")}` : undefined;
}

const ok = (r: InvokeResult) => !r.isError && (typeof r.result !== "object" || r.result === null || !("outcome" in r.result) || r.result.outcome === "succeeded");

export function planAdds(rows: FixtureRow[], a: ReplaceTypeArgs): Array<Record<string, unknown>> {
  return rows.map((r) => {
    const address = singleAddress(r.patch);
    return {
      type: a.type,
      mode: a.mode,
      fid: Number(r.fid),
      count: 1,
      ...(address ? { address } : {}),
      ...(a.keep_names !== false && r.name ? { name: r.name } : {}),
      ...(a.stage ?? r.stage ? { stage: a.stage ?? r.stage } : {}),
      exclusive: true,
    };
  });
}

export function planPlacements(poses: Map<number, FixturePose>, fids: number[]): Array<Record<string, unknown>> {
  return fids.filter((f) => poses.has(f) && !poses.get(f)!.unreadable.some((u) => /^(POS|ROT)[XYZ]$/.test(u))).map((f) => {
    const p = poses.get(f)!;
    return { fid: f, position: p.position, rotation: p.rotation, ...(typeof p.mirrorMesh === "boolean" ? { mirror_mesh: p.mirrorMesh } : {}) };
  });
}

export async function replaceType(bridge: Gma3Bridge, invoke: Invoke, a: ReplaceTypeArgs, t: number): Promise<{ result: Record<string, unknown>; isError: boolean }> {
  const operation = "patch_replace_type";
  const steps: Array<Record<string, unknown>> = [];
  const done = (outcome: string, summary: string, extra: Record<string, unknown> = {}) => ({ result: { operation, outcome, summary, steps, ...extra }, isError: outcome !== "succeeded" && outcome !== "preview" });
  if (!a.preview && a.exclusive !== true) return done("failed", "exclusive must be true: patch changes need exclusive use of the console and have no undo");
  const fids = [...new Set(a.fids)];
  if (!fids.length || fids.length > 64 || fids.some((f) => !Number.isInteger(f) || f < 1)) return done("failed", "fids: 1-64 positive integers");

  const rows = await listFids(bridge, fids, t);
  const missing = fids.filter((f) => !rows.has(f));
  if (missing.length) return done("failed", `no fixture with FID ${missing.join(", ")}; nothing was changed`);
  const list = fids.map((f) => rows.get(f)!);
  const multi = list.filter((r) => String(r.patch ?? "").includes(",") || (r.breaks?.length ?? 0) > 1).map((r) => r.fid);
  if (multi.length) return done("failed", `FID ${multi.join(", ")} use several DMX breaks; gma3_patch_add patches one break only. Nothing was changed`);
  const nested = list.filter((r) => (r.subfixtures ?? 0) > 0).map((r) => r.fid);
  if (nested.length) return done("failed", `FID ${nested.join(", ")} are grouping fixtures with sub-fixtures; gma3_patch_remove refuses them. Nothing was changed`);
  const poses = a.keep_positions === false ? new Map<number, FixturePose>() : await readPoses(bridge, fids, t);
  const before = list.map((r) => ({ fid: r.fid, name: r.name, type: r.type, mode: r.mode, address: singleAddress(r.patch) ?? null, stage: r.stage, pose: poses.get(Number(r.fid)) ? { position: poses.get(Number(r.fid))!.position, rotation: poses.get(Number(r.fid))!.rotation } : null }));
  steps.push({ name: "read", status: "succeeded", fixtures: before.length });
  const adds = planAdds(list, a);
  const placements = planPlacements(poses, fids);
  const plan = { gma3_patch_remove: { fids, exclusive: true }, gma3_patch_add: adds, ...(placements.length ? { gma3_place_fixtures: { placements, unit: "m" } } : {}) };
  if (a.preview) return done("preview", `preview: ${fids.length} fixture(s) would be removed and added again as type ${a.type} mode ${a.mode}; nothing was sent`, { before, plan });

  // The new type and mode must exist before anything is removed: one patch_add preview would need the FIDs free, so
  // the type list is checked here.
  const types = (await bridge.request("patch.types", {}, t).catch(() => null)) as { types?: Array<{ no?: number; name?: string; modes?: Array<{ name?: string; no?: number }> }> } | null;
  const ty = types?.types?.find((x) => String(x.no) === String(a.type) || String(x.name ?? "").toLowerCase() === String(a.type).toLowerCase());
  if (types && !ty) return done("failed", `fixture type ${a.type} is not in the show (import it first: gma3_patch_import); nothing was changed`, { before });
  if (ty?.modes?.length && !ty.modes.some((m) => String(m.no) === String(a.mode) || String(m.name ?? "").toLowerCase() === String(a.mode).toLowerCase())) {
    return done("failed", `type ${ty.name} has no mode ${a.mode} (modes: ${ty.modes.map((m) => m.name).join(", ")}); nothing was changed`, { before });
  }

  const rm = await invoke("gma3_patch_remove", plan.gma3_patch_remove);
  steps.push({ name: "remove", tool: "gma3_patch_remove", ok: ok(rm), result: rm.result });
  if (!ok(rm)) return done("failed", "the removal did not succeed; see its result (nothing was added)", { before });
  const added: number[] = [];
  for (const add of adds) {
    const r = await invoke("gma3_patch_add", add);
    steps.push({ name: `add_${add.fid}`, tool: "gma3_patch_add", ok: ok(r), result: r.result });
    if (!ok(r)) return done("partial", `FID ${add.fid} could not be added (${added.length} of ${adds.length} added); the old fixtures are already removed: add the rest by hand from before`, { before, added });
    added.push(Number(add.fid));
  }
  if (placements.length) {
    const r = await invoke("gma3_place_fixtures", { placements, unit: "m" });
    steps.push({ name: "place", tool: "gma3_place_fixtures", ok: ok(r), result: r.result });
    if (!ok(r)) return done("partial", "the fixtures were replaced but their 3D poses were not all restored; place them from before", { before, added });
  }
  return done("succeeded", `${added.length} fixture(s) replaced by type ${a.type} mode ${a.mode} at the same FIDs and addresses${placements.length ? ", 3D poses restored" : ""}. Groups, presets and cues lost these fixtures' values: rebuild them`, { before, added });
}

export const registerReplaceTypeTools: RegisterTools = (server, ctx) => {
  server.registerTool(
    "gma3_patch_replace_type",
    {
      title: "Replace fixtures' type in place",
      description:
        "Swap fixtures to another fixture type and mode when gma3_patch_retype refuses (different channels or mode names): read their patch rows and 3D poses, gma3_patch_remove them, gma3_patch_add the new type at the same FIDs, DMX addresses and names (one session per fixture), and gma3_place_fixtures them back at the same position, rotation and mesh mirroring. " +
        "Each step is that tool's own session with its isolation check and read-back; a failed step stops the rest and the result has the previous rows (type, mode, address, pose) to restore by hand. " +
        "Removing fixtures removes their values from groups, presets and cues: rebuild those afterwards. Prefer gma3_patch_retype when the channels are the same (it keeps everything). " +
        "The new type must already be in the show (gma3_patch_import). preview: true returns the plan only. Requires exclusive: true. NO UNDO.",
      inputSchema: {
        fids: z.array(z.number().int()).min(1).max(64),
        type: z.union([z.string(), z.number()]).describe("New fixture type, number or name (gma3_patch_types)"),
        mode: z.union([z.string(), z.number()]).describe("DMX mode of the new type"),
        stage: z.string().optional().describe("Stage for the new fixtures (default: each fixture's own)"),
        keep_names: z.boolean().optional().describe("Give the new fixtures the old names (default true)"),
        keep_positions: z.boolean().optional().describe("Restore the 3D poses (default true)"),
        exclusive: z.boolean().optional(),
        preview: z.boolean().optional(),
      },
    },
    async (args) => {
      if (!ctx.invoke) return { ...json({ error: "this server has no tool registry (ctx.invoke)" }), isError: true };
      try {
        const { result, isError } = await replaceType(ctx.bridge, ctx.invoke, args as ReplaceTypeArgs, ctx.requestTimeoutMs);
        return { ...json(result), ...(isError ? { isError: true } : {}) };
      } catch (err) {
        return { ...json({ operation: "patch_replace_type", outcome: "failed", error: (err as Error).message }), isError: true };
      }
    },
  );
};
