/**
 * gma3_layout_fixtures: rig shapes in 3D (row, arc, circle, rays, cylinder) computed here and written with
 * gma3_place_fixtures (read back, restore list). Rotations follow the console's convention R = Rz(z)·Ry(y)·Rx(x)
 * (extrinsic xyz, live 2026-12-06):
 *
 *   - `rotation` is each fixture's base rotation before the shape turns it, e.g. (-90, 0, 0) to stand a fixture
 *     with a long axis upright facing the audience; it is a parameter, never assumed per fixture type.
 *   - horizontal shapes (arc, circle, cylinder) turn the base about Z: facing "out" adds θ + 90 to z, "in" θ - 90
 *     (θ = the fixture's angle around the centre, 0 = stage left of it, 90 = upstage), "none" keeps the base.
 *   - rays lie in the vertical plane through the centre (X right, Z up) at angles φ (0 = to the right, 90 = up): with a
 *     base of (-90, 0, 0) a fixture's local Y runs along the ray at y = -(φ + 90) (the sun-ray fan of 2026-12-07).
 */
import { z } from "zod";
import type { Invoke } from "../registry.js";
import { json, type RegisterTools } from "./context.js";

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

const r4 = (n: number) => Math.round(n * 10000) / 10000;
const rad = (d: number) => (d * Math.PI) / 180;
const norm180 = (d: number) => {
  let v = ((d + 180) % 360 + 360) % 360 - 180;
  if (v === -180) v = 180;
  return r4(v);
};

export type Facing = "out" | "in" | "none";

export interface LayoutSpec {
  kind: "row" | "arc" | "circle" | "rays" | "cylinder";
  fids: number[];
  rotation?: Vec3;
  /** row */
  from?: Vec3;
  to?: Vec3;
  /** arc, circle, rays, cylinder */
  center?: Vec3;
  radius?: number;
  start_deg?: number;
  end_deg?: number;
  facing?: Facing;
  /** cylinder: fixtures per ring and the ring heights */
  per_ring?: number;
  heights?: number[];
}

/** Angles from start to end, both included (a full circle leaves the end out). */
export function angles(n: number, start: number, end: number, fullCircle: boolean): number[] {
  if (n === 1) return [start];
  const step = fullCircle ? (end - start) / n : (end - start) / (n - 1);
  return Array.from({ length: n }, (_, i) => start + step * i);
}

export function layoutPlacements(s: LayoutSpec): Array<{ fid: number; position: Vec3; rotation: Vec3 }> {
  const n = s.fids.length;
  if (!n) throw new Error("fids is empty");
  const base = s.rotation ?? { x: 0, y: 0, z: 0 };
  const facing = s.facing ?? "out";
  const turnZ = (theta: number) => (facing === "out" ? theta + 90 : facing === "in" ? theta - 90 : 0);
  const need = <T>(v: T | undefined, what: string): T => {
    if (v === undefined) throw new Error(`${s.kind} needs ${what}`);
    return v;
  };
  switch (s.kind) {
    case "row": {
      const a = need(s.from, "from");
      const b = need(s.to, "to");
      return s.fids.map((fid, i) => {
        const t = n === 1 ? 0 : i / (n - 1);
        return { fid, position: { x: r4(a.x + (b.x - a.x) * t), y: r4(a.y + (b.y - a.y) * t), z: r4(a.z + (b.z - a.z) * t) }, rotation: { x: base.x, y: base.y, z: base.z } };
      });
    }
    case "arc":
    case "circle": {
      const c = need(s.center, "center");
      const r = need(s.radius, "radius");
      const full = s.kind === "circle";
      const as = angles(n, s.start_deg ?? 0, full ? (s.start_deg ?? 0) + 360 : need(s.end_deg, "end_deg"), full);
      return s.fids.map((fid, i) => ({ fid, position: { x: r4(c.x + r * Math.cos(rad(as[i]))), y: r4(c.y + r * Math.sin(rad(as[i]))), z: c.z }, rotation: { x: base.x, y: base.y, z: norm180(base.z + turnZ(as[i])) } }));
    }
    case "cylinder": {
      const c = need(s.center, "center");
      const r = need(s.radius, "radius");
      const heights = need(s.heights, "heights");
      const per = s.per_ring ?? Math.ceil(n / heights.length);
      if (per * heights.length < n) throw new Error(`${heights.length} rings of ${per} hold ${per * heights.length} fixtures, not ${n}`);
      return s.fids.map((fid, i) => {
        const ring = Math.floor(i / per);
        const a = (s.start_deg ?? 0) + (360 / per) * (i % per);
        return { fid, position: { x: r4(c.x + r * Math.cos(rad(a))), y: r4(c.y + r * Math.sin(rad(a))), z: heights[ring] }, rotation: { x: base.x, y: base.y, z: norm180(base.z + turnZ(a)) } };
      });
    }
    case "rays": {
      const c = need(s.center, "center");
      const r = need(s.radius, "radius");
      const as = angles(n, s.start_deg ?? 180, s.end_deg ?? 0, false);
      return s.fids.map((fid, i) => ({ fid, position: { x: r4(c.x + r * Math.cos(rad(as[i]))), y: c.y, z: r4(c.z + r * Math.sin(rad(as[i]))) }, rotation: { x: base.x, y: norm180(base.y - (as[i] + 90)), z: base.z } }));
    }
  }
}

const vec = z.object({ x: z.number(), y: z.number(), z: z.number() });

export const registerLayout3dTools: RegisterTools = (server, ctx) => {
  server.registerTool(
    "gma3_layout_fixtures",
    {
      title: "Place fixtures in a shape (row, arc, circle, rays, cylinder)",
      description:
        "Compute positions and rotations for a shape and write them with gma3_place_fixtures (read back; its result has the restore list). Metres; X stage left, Y upstage, Z up. " +
        "rotation: each fixture's base rotation before the shape turns it (e.g. {x: -90, y: 0, z: 0} for a fixture with a long axis standing upright facing the audience; give what your fixture type needs). " +
        "row {from, to}; arc {center, radius, start_deg, end_deg} and circle {center, radius, start_deg} horizontal (0° = stage left of the centre, 90° = upstage), facing out (default), in or none (adds θ ± 90 to rotation z); " +
        "cylinder {center, radius, heights[], per_ring}; rays {center, radius (to each fixture's centre), start_deg (default 180 = left), end_deg (default 0 = right)} in the vertical plane through the centre, each fixture turned along its ray (rotation y = base y - (φ + 90)). preview: true returns the placements only.",
      inputSchema: {
        kind: z.enum(["row", "arc", "circle", "rays", "cylinder"]),
        fids: z.array(z.number().int()).min(1).max(256),
        rotation: vec.optional(),
        from: vec.optional(),
        to: vec.optional(),
        center: vec.optional(),
        radius: z.number().positive().optional(),
        start_deg: z.number().optional(),
        end_deg: z.number().optional(),
        facing: z.enum(["out", "in", "none"]).optional(),
        per_ring: z.number().int().min(1).optional(),
        heights: z.array(z.number()).optional(),
        preview: z.boolean().optional(),
      },
    },
    async (args) => {
      try {
        const placements = layoutPlacements(args as LayoutSpec);
        if (args.preview || !ctx.invoke) return json({ operation: "layout_fixtures", outcome: "preview", placements });
        const r = await (ctx.invoke as Invoke)("gma3_place_fixtures", { placements, unit: "m" });
        return { ...json({ operation: "layout_fixtures", placements: placements.length, result: r.result }), ...(r.isError ? { isError: true } : {}) };
      } catch (err) {
        return { ...json({ operation: "layout_fixtures", outcome: "failed", error: (err as Error).message }), isError: true };
      }
    },
  );
};
