/**
 * Starting the bridge plugin again when it is gone (fork addition, item "bridge after LoadShow").
 *
 * Every LoadShow / NewShow unloads the plugin, and a show without OSC input cannot be reached either. When a request
 * finds the bridge unreachable before anything was sent, the server sends `Plugin "gma3_mcp_bridge"` over OSC (/cmd),
 * waits and lets the request connect once more. Over OSC the plugin starts in the GUI session; never over the
 * terminal client: a plugin started there runs in a second user session ("Multi user access conflict" on every patch
 * session, and closing that terminal hangs the plugin until onPC restarts).
 *
 * GMA3_BRIDGE_AUTOSTART: "osc" (default) or "off". At most one attempt per GMA3_BRIDGE_AUTOSTART_INTERVAL_MS (20 s), so
 * a show whose OSC input is off does not get a command per request.
 */
export interface AutostartState {
  mode: "osc" | "off";
  attempts: number;
  last?: { at: string; op: string; sent: boolean; error?: string };
}

export function autostartMode(env: NodeJS.ProcessEnv = process.env): "osc" | "off" {
  return /^(0|off|no|false)$/i.test((env.GMA3_BRIDGE_AUTOSTART ?? "osc").trim()) ? "off" : "osc";
}

export function makeAutostart(o: {
  mode: "osc" | "off";
  send: (command: string) => Promise<void>;
  waitMs?: number;
  minIntervalMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): { hook: (op: string) => Promise<boolean>; state: AutostartState } {
  const state: AutostartState = { mode: o.mode, attempts: 0 };
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let lastAt = Number.NEGATIVE_INFINITY;
  const hook = async (op: string): Promise<boolean> => {
    if (o.mode === "off") return false;
    if (now() - lastAt < (o.minIntervalMs ?? 20_000)) return false;
    lastAt = now();
    state.attempts++;
    try {
      await o.send('Plugin "gma3_mcp_bridge"');
      state.last = { at: new Date(lastAt).toISOString(), op, sent: true };
    } catch (err) {
      state.last = { at: new Date(lastAt).toISOString(), op, sent: false, error: (err as Error).message };
      return false;
    }
    await sleep(o.waitMs ?? 2500);
    return true;
  };
  return { hook, state };
}
