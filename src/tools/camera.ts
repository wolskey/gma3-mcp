/**
 * gma3_frame_camera: put a 3D camera in front of the whole rig (the bounding box of the fixtures' positions).
 *
 * Camera objects (ShowData.UserProfiles.<profile>.Cameras, live 2026-12-08) have POSX/POSY/POSZ (metres), PAN, TILT,
 * ROLL (degrees), FOV (45 by default) and PIVOT. The camera is placed on the audience side (-Y) of the box's centre at
 * the distance where the box fits the field of view (FOV vertical, aspect for the horizontal one) with a margin, at
 * the centre's height, looking straight upstage (pan 0, tilt 0: no sign convention to guess). Camera 1 (Auto) is
 * system-locked: use another camera. Each property is written with gma3_set_property (read back).
 */
import { z } from "zod";
import type { Gma3Bridge } from "../bridge.js";
import type { Invoke } from "../registry.js";
import { json, type RegisterTools } from "./context.js";
import { readPoses } from "./positions.js";

export interface Box {
  min: { x: number; y: number; z: number };
  max: { x: number; y: number; z: number };
}

export function boundingBox(points: Array<{ x: number; y: number; z: number }>): Box {
  const pts = points.filter((p) => [p.x, p.y, p.z].every(Number.isFinite));
  if (!pts.length) throw new Error("no fixture has a readable position");
  const min = { x: Math.min(...pts.map((p) => p.x)), y: Math.min(...pts.map((p) => p.y)), z: Math.min(...pts.map((p) => p.z)) };
  const max = { x: Math.max(...pts.map((p) => p.x)), y: Math.max(...pts.map((p) => p.y)), z: Math.max(...pts.map((p) => p.z)) };
  return { min, max };
}

const r3 = (n: number) => Math.round(n * 1000) / 1000;

export function framing(box: Box, o: { fov?: number; aspect?: number; margin?: number; pad?: number } = {}) {
  const fov = ((o.fov ?? 45) * Math.PI) / 180;
  const aspect = o.aspect ?? 16 / 9;
  const pad = o.pad ?? 0.5; // fixture bodies stick out of their centre points
  const w = box.max.x - box.min.x + 2 * pad;
  const h = box.max.z - box.min.z + 2 * pad;
  const hfov = 2 * Math.atan(Math.tan(fov / 2) * aspect);
  const dist = Math.max(h / 2 / Math.tan(fov / 2), w / 2 / Math.tan(hfov / 2)) * (o.margin ?? 1.15);
  const c = { x: (box.min.x + box.max.x) / 2, y: (box.min.y + box.max.y) / 2, z: (box.min.z + box.max.z) / 2 };
  return { position: { x: r3(c.x), y: r3(box.min.y - pad - dist), z: r3(c.z) }, center: { x: r3(c.x), y: r3(c.y), z: r3(c.z) }, distance: r3(dist), pan: 0, tilt: 0 };
}

export async function frameCamera(bridge: Gma3Bridge, invoke: Invoke, a: { camera: number; fids?: number[]; fov?: number; aspect?: number; margin?: number; preview?: boolean }, t: number) {
  if (a.camera === 1) throw new Error("Camera 1 (Auto) is system-locked; use another camera number");
  let fids = a.fids;
  if (!fids?.length) {
    const list = (await bridge.request("patch.list", { limit: 2000 }, t)) as { fixtures?: Array<{ fid?: number | string; depth?: number; parentFid?: unknown }> };
    fids = (list.fixtures ?? []).filter((f) => typeof f.fid === "number" && !f.parentFid).map((f) => Number(f.fid));
  }
  if (!fids.length) throw new Error("no fixtures to frame");
  const poses = await readPoses(bridge, fids, t);
  const box = boundingBox([...poses.values()].map((p) => p.position));
  const cam = (await bridge.request("object", { ref: `Camera ${a.camera}` }, t).catch(() => null)) as { properties?: Record<string, unknown>; name?: string } | null;
  if (!cam) throw new Error(`Camera ${a.camera} does not exist (store one in the camera pool first)`);
  const fov = a.fov ?? (Number(String(Object.entries(cam.properties ?? {}).find(([k]) => k.toUpperCase() === "FOV")?.[1] ?? "45")) || 45);
  const f = framing(box, { fov, aspect: a.aspect, margin: a.margin });
  const writes: Array<[string, string]> = [["POSX", String(f.position.x)], ["POSY", String(f.position.y)], ["POSZ", String(f.position.z)], ["PAN", "0"], ["TILT", "0"], ["ROLL", "0"]];
  const plan = { camera: a.camera, name: cam.name, fixtures: fids.length, box, ...f, fov, writes: Object.fromEntries(writes) };
  if (a.preview) return { result: { operation: "frame_camera", outcome: "preview", ...plan }, isError: false };
  const failed: string[] = [];
  for (const [p, v] of writes) {
    const r = await invoke("gma3_set_property", { ref: `Camera ${a.camera}`, property: p, value: v });
    if (r.isError) failed.push(`${p}: ${r.text.slice(0, 200)}`);
  }
  return { result: { operation: "frame_camera", outcome: failed.length ? "failed" : "succeeded", ...plan, ...(failed.length ? { failed } : {}) }, isError: failed.length > 0 };
}

export const registerCameraTools: RegisterTools = (server, ctx) => {
  server.registerTool(
    "gma3_frame_camera",
    {
      title: "Frame a 3D camera on the whole rig",
      description:
        "Point a camera (not Camera 1, the system-locked Auto) at the whole rig: the bounding box of the fixtures' 3D positions (fids, default every top-level fixture), the camera on the audience side at the distance where the box fits its field of view (FOV read from the camera, aspect default 16:9, margin default 1.15), at the box's centre height, looking straight upstage (pan, tilt, roll 0). " +
        "Each property is written with gma3_set_property and read back. preview: true returns the box and the camera pose only. Use the camera in a view with gma3_store_view (window 3d, camera: its name).",
      inputSchema: {
        camera: z.number().int().min(2),
        fids: z.array(z.number().int()).optional(),
        fov: z.number().min(5).max(170).optional(),
        aspect: z.number().positive().optional(),
        margin: z.number().min(1).max(5).optional(),
        preview: z.boolean().optional(),
      },
    },
    async (args) => {
      try {
        if (!ctx.invoke) throw new Error("no tool registry");
        const { result, isError } = await frameCamera(ctx.bridge, ctx.invoke, args, ctx.requestTimeoutMs);
        return { ...json(result), ...(isError ? { isError: true } : {}) };
      } catch (err) {
        return { ...json({ operation: "frame_camera", outcome: "failed", error: (err as Error).message }), isError: true };
      }
    },
  );
};
