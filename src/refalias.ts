/**
 * Object references the console's own syntax gets wrong (onPC 2.5.1, live 2026-12-07):
 *
 *   "Sequence N OffCue [Part p]"   the sequence's OffCue (and its part, e.g. Part 0 for its Command or CueInFade).
 *   "Sequence N CueZero [Part p]"  its CueZero.
 *
 * The obvious spellings are traps: the address "<sequence>.0" and "Sequence N Cue 0" reached CUE 1, not the OffCue,
 * so a command written "into the OffCue" changed the first cue. The working reference was the name path
 * ShowData.DataPools.Default.Sequences.<name>.OffCue.Part 0. These aliases list the sequence's children and return
 * their name path (addrNative). Not the numeric address: a cue's address ends in its number x 1000, the OffCue's in
 * ".0", which the console resolves to the first cue again (live 2026-12-08: Sequence 6's OffCue reads Addr
 * 14.14.1.7.6.0, its cue 1 14.14.1.7.6.2000, and FromAddr("14.14.1.7.6.0") returned cue 1).
 */
import type { Gma3Bridge } from "./bridge.js";

const ALIAS = /^\s*Sequence\s+(\d+)\s+(OffCue|CueZero)(?:\s+Part\s+(\d+))?\s*$/i;
/** A numeric address whose last part is 0: a cue's Part 0, or the OffCue's address that resolves to cue 1. */
const ZERO_ADDR = /^\s*\d+(?:\.\d+)*\.0\s*$/;

interface Child {
  name?: string;
  class?: string;
  addr?: string;
  addrNative?: string;
}

/** The reference the bridge resolves to this child: its name path (see above), never its numeric address. */
function refOf(c: Child): string | undefined {
  const p = c.addrNative;
  // resolve() walks a dotted path from ShowData/Root; a name with a dot would split (the console refuses dots in names).
  return typeof p === "string" && /^(ShowData|Root)\./.test(p) ? p : undefined;
}

async function childrenOf(bridge: Gma3Bridge, ref: string): Promise<Child[]> {
  const res = (await bridge.request("children", { ref, fields: ["Name"], limit: 2000 })) as { items?: Child[]; children?: Child[] } | Child[];
  if (Array.isArray(res)) return res;
  return res.items ?? res.children ?? [];
}

export function isRefAlias(ref: string): boolean {
  return ALIAS.test(ref);
}

/** The name path an alias stands for, or the ref unchanged. Throws for "<addr>.0" when `forWrite`. */
export async function resolveRefAlias(bridge: Gma3Bridge, ref: string, opts: { forWrite?: boolean } = {}): Promise<string> {
  if (opts.forWrite && ZERO_ADDR.test(ref)) {
    // "<cue>.0" is a cue's Part 0 and resolves right; "<sequence>.0" is the OffCue's own address and resolves to a CUE
    // (cue 1). A write whose ".0" address lands on a cue is refused.
    const o = (await bridge.request("object", { ref, properties: false }).catch(() => null)) as { class?: string } | null;
    if (!o || o.class === "Cue") {
      throw new Error(
        `${ref}: an address ending in .0 that ${o ? "resolves to a cue" : "could not be resolved"} is not the OffCue (on onPC 2.5.1 "<sequence>.0" resolved to cue 1, so a write meant for the OffCue changed the first cue). ` +
          `Use the ref "Sequence N OffCue" (or "Sequence N OffCue Part 0" for its Command and CueInFade).`,
      );
    }
  }
  const m = ref.match(ALIAS);
  if (!m) return ref;
  const [, seq, which, part] = m;
  const kids = await childrenOf(bridge, `Sequence ${seq}`);
  const wanted = which.toLowerCase();
  const target = kids.find((c) => String(c.name ?? "").toLowerCase() === wanted);
  const targetRef = target && refOf(target);
  if (!targetRef) throw new Error(`Sequence ${seq} has no ${which} child with a name path (children: ${kids.map((c) => c.name).slice(0, 8).join(", ")}${kids.length > 8 ? ", ..." : ""})`);
  if (part === undefined) return targetRef;
  const parts = await childrenOf(bridge, targetRef);
  const p = parts.find((c) => String(c.name ?? "").replace(/\s+/g, " ").toLowerCase() === `part ${Number(part)}`);
  const partRef = p && refOf(p);
  if (!partRef) throw new Error(`the ${which} of Sequence ${seq} has no Part ${part}`);
  return partRef;
}
