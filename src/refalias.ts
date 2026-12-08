/**
 * Object references the console's own syntax gets wrong (onPC 2.5.1, live 2026-12-07):
 *
 *   "Sequence N OffCue [Part p]"   the sequence's OffCue (and its part, e.g. Part 0 for its Command or CueInFade).
 *   "Sequence N CueZero [Part p]"  its CueZero.
 *
 * The obvious spellings are traps: the address "<sequence>.0" and "Sequence N Cue 0" reached CUE 1, not the OffCue,
 * so a command written "into the OffCue" changed the first cue. The working reference was the name path
 * ShowData.DataPools.Default.Sequences.<name>.OffCue.Part 0. These aliases resolve the same objects by listing the
 * sequence's children and returning their numeric address (independent of the sequence's name and data pool).
 */
import type { Gma3Bridge } from "./bridge.js";

const ALIAS = /^\s*Sequence\s+(\d+)\s+(OffCue|CueZero)(?:\s+Part\s+(\d+))?\s*$/i;
/** A numeric address whose last part is 0: not an OffCue (it resolved to cue 1). */
const ZERO_ADDR = /^\s*\d+(?:\.\d+)*\.0\s*$/;

interface Child {
  name?: string;
  class?: string;
  addr?: string;
}

async function childrenOf(bridge: Gma3Bridge, ref: string): Promise<Child[]> {
  const res = (await bridge.request("children", { ref, fields: ["Name"], limit: 2000 })) as { items?: Child[]; children?: Child[] } | Child[];
  if (Array.isArray(res)) return res;
  return res.items ?? res.children ?? [];
}

export function isRefAlias(ref: string): boolean {
  return ALIAS.test(ref);
}

/** The numeric address an alias stands for, or the ref unchanged. Throws for "<addr>.0" when `forWrite`. */
export async function resolveRefAlias(bridge: Gma3Bridge, ref: string, opts: { forWrite?: boolean } = {}): Promise<string> {
  if (opts.forWrite && ZERO_ADDR.test(ref)) {
    throw new Error(
      `${ref}: an address ending in .0 is not the OffCue (on onPC 2.5.1 it resolved to cue 1, so a write meant for the OffCue changed the first cue). ` +
        `Use the ref "Sequence N OffCue" (or "Sequence N OffCue Part 0" for its Command and CueInFade).`,
    );
  }
  const m = ref.match(ALIAS);
  if (!m) return ref;
  const [, seq, which, part] = m;
  const kids = await childrenOf(bridge, `Sequence ${seq}`);
  const wanted = which.toLowerCase();
  const target = kids.find((c) => String(c.name ?? "").toLowerCase() === wanted);
  if (!target?.addr) throw new Error(`Sequence ${seq} has no ${which} child (children: ${kids.map((c) => c.name).slice(0, 8).join(", ")}${kids.length > 8 ? ", ..." : ""})`);
  if (part === undefined) return target.addr;
  const parts = await childrenOf(bridge, target.addr);
  const p = parts.find((c) => String(c.name ?? "").replace(/\s+/g, " ").toLowerCase() === `part ${Number(part)}`) ?? (Number(part) === 0 && parts.length ? parts[0] : undefined);
  if (!p?.addr) throw new Error(`the ${which} of Sequence ${seq} has no Part ${part}`);
  return p.addr;
}
