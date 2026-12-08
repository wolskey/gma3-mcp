/**
 * The console's System Monitor, read through MA's own terminal client.
 *
 *   gma3_system_monitor   read the System Monitor of the station: history and new lines, filtered by text,
 *                         source task and severity, with a cursor for "what happened since my last read"
 *
 * The Lua API cannot read the System Monitor (GetTextScreenLineCount counts its lines, nothing returns their
 * text, and the SystemMonitor TextView exposes no content). onPC ships `bin/app_terminal.exe`, whose
 * `sysmon <ip>` command connects to a station over the SystemMonitor protocol and prints the full history
 * followed by every new line. This module keeps one such terminal running per server, parses its output into
 * a ring buffer and serves reads from it. It needs neither the bridge nor gma3_lua, so it also shows what
 * happens while the bridge is down (plugin errors, show loads, crashes of a Lua plugin).
 *
 * Contract:
 *   - Read-only: the terminal is started without any command but `sysmon`; nothing is sent to the console.
 *   - Every entry gets a sequence number (`seq`) that only grows, also across reconnects; `after` returns
 *     only entries newer than a seq. A reconnect replays the history; entries older than the last one already
 *     buffered are skipped so a cursor never sees a line twice.
 *   - Severity comes from the console's colour: red is error, yellow is warning, anything else info.
 *   - Times are the console's own text (h/m/s of the station clock); they are not converted.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { json, type RegisterTools } from "./context.js";

export type Severity = "error" | "warning" | "info";

export interface SysmonEntry {
  seq: number;
  /** Station clock as the console prints it, e.g. "11h21m03.048s". */
  time: string;
  /** Task that wrote the line (App, MainTask, WebServer, ...). */
  source: string;
  severity: Severity;
  text: string;
}

export interface ParsedLine {
  time: string;
  source: string;
  severity: Severity;
  text: string;
}

/** Delay between the terminal's "Unconnected>" prompt and the first command it reliably reads. */
export const TERMINAL_READY_MS = 800;

/** Interval of the empty lines that keep app_terminal reading stdin and passing on output. */
export const KICK_MS = 250;

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;]*m/g;
const ENTRY = /^(?:[^\s>]*>)?\s*(\d+h\d{2}m\d{2}(?:\.\d+)?s)\s+(.+?) : (.*)$/;

/** Severity from the SGR colours on a raw line: red (31/91) is error, yellow (33/93) warning. */
export function severityOf(raw: string): Severity {
  const codes = [...raw.matchAll(/\x1b\[([0-9;]*)m/g)].flatMap((m) => m[1].split(";"));
  if (codes.some((c) => c === "31" || c === "91")) return "error";
  if (codes.some((c) => c === "33" || c === "93")) return "warning";
  return "info";
}

export function stripAnsi(raw: string): string {
  return raw.replace(ANSI, "");
}

/** Parse one terminal line; null when it is not a timestamped System Monitor entry. */
export function parseSysmonLine(raw: string): ParsedLine | null {
  const m = stripAnsi(raw).match(ENTRY);
  if (!m) return null;
  return { time: m[1], source: m[2].trim(), severity: severityOf(raw), text: m[3].trimEnd() };
}

/** "11h21m03.048s" as milliseconds, for ordering entries across a reconnect. */
export function timeMs(time: string): number {
  const m = time.match(/^(\d+)h(\d+)m(\d+(?:\.\d+)?)s$/);
  return m ? (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000 : NaN;
}

/** Newest `gma3_<version>/bin/app_terminal(.exe)` below the usual install roots, or GMA3_TERMINAL. */
export function findTerminal(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.GMA3_TERMINAL) return fs.existsSync(env.GMA3_TERMINAL) ? env.GMA3_TERMINAL : null;
  const exe = process.platform === "win32" ? "app_terminal.exe" : "app_terminal";
  const roots = [
    env.GMA3_PROGRAM_DIR,
    env.ProgramFiles && path.join(env.ProgramFiles, "MALightingTechnology"),
    "C:\\Program Files\\MALightingTechnology",
  ].filter((r): r is string => !!r);
  for (const root of roots) {
    let dirs: string[];
    try {
      dirs = fs.readdirSync(root).filter((d) => /^gma3_\d/.test(d));
    } catch {
      continue;
    }
    dirs.sort((a, b) => compareVersions(b, a));
    for (const d of dirs) {
      const candidate = path.join(root, d, "bin", exe);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function compareVersions(a: string, b: string): number {
  const pa = a.replace(/^gma3_/, "").split(".").map(Number);
  const pb = b.replace(/^gma3_/, "").split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

export interface SysmonOptions {
  terminal: string | null;
  host: string;
  /** Entries kept in memory. */
  capacity: number;
}

/**
 * One `app_terminal sysmon <host>` process and the entries it printed. Started on first use, restarted on the
 * next read after it exits.
 */
export class SystemMonitor {
  private child: ChildProcessWithoutNullStreams | null = null;
  private entries: SysmonEntry[] = [];
  private seq = 0;
  private partial = "";
  private lastData = 0;
  private startedAt = 0;
  private connected = false;
  private restarts = 0;
  /** Time of the newest buffered entry; replayed history at or before it is skipped after a reconnect. */
  private skipUntil: { ms: number; text: string } | null = null;
  private readonly events = new EventEmitter();
  /** Terminal output that is not an entry (connection errors, terminal chatter), newest last. */
  readonly terminalLog: string[] = [];

  constructor(readonly opts: SysmonOptions) {
    this.events.setMaxListeners(0);
  }

  get running(): boolean {
    return this.child !== null;
  }

  status() {
    return {
      terminal: this.opts.terminal,
      host: this.opts.host,
      running: this.running,
      connected: this.connected,
      buffered: this.entries.length,
      capacity: this.opts.capacity,
      lastSeq: this.seq,
      restarts: this.restarts,
    };
  }

  /**
   * Start the terminal if needed and wait until the replayed history has arrived (quiet for `settleMs`). The
   * station sends the history in batches with gaps of several hundred ms and no end marker.
   */
  async ensureStarted(settleMs = 1500, maxMs = 10000): Promise<void> {
    if (!this.child) this.start();
    const deadline = this.startedAt + maxMs;
    while (Date.now() < deadline) {
      const quietFor = Date.now() - (this.lastData || this.startedAt);
      if (this.connected && quietFor >= settleMs) return;
      if (!this.child) return;
      await sleep(Math.min(100, Math.max(10, deadline - Date.now())));
    }
  }

  restart(): void {
    this.stop();
    this.start();
  }

  stop(): void {
    const c = this.child;
    this.child = null;
    if (c && c.exitCode === null) {
      try {
        c.stdin.end("exit\n");
      } catch {
        /* already closed */
      }
      c.kill();
    }
  }

  private start(): void {
    const exe = this.opts.terminal;
    if (!exe) throw new Error("grandMA3 app_terminal not found; set GMA3_TERMINAL to .../gma3_<version>/bin/app_terminal.exe");
    if (this.startedAt) this.restarts++;
    const last = this.entries[this.entries.length - 1];
    this.skipUntil = last ? { ms: timeMs(last.time), text: last.text } : null;
    this.connected = false;
    this.partial = "";
    this.lastData = 0;
    this.startedAt = Date.now();
    const child = spawn(exe, [], { cwd: path.dirname(exe), windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    this.child = child;
    let sent = false;
    let kick: NodeJS.Timeout | undefined;
    const send = () => {
      if (sent || this.child !== child) return;
      sent = true;
      child.stdin.write(`sysmon ${this.opts.host}\n`);
      // app_terminal acts on a stdin line only when more input follows it, and it passes on new monitor lines
      // only while stdin is active: without input after the history, live lines never arrive. Empty lines,
      // for as long as the terminal runs, keep both going; the protocol ignores them.
      kick = setInterval(() => {
        if (this.child !== child) clearInterval(kick);
        else child.stdin.write("\n");
      }, KICK_MS);
    };
    // "Unconnected>" is printed before the terminal reads stdin; give it a moment after that.
    let fallback = setTimeout(send, 3000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (!sent && chunk.includes("Unconnected>")) {
        clearTimeout(fallback);
        fallback = setTimeout(send, TERMINAL_READY_MS);
      }
      // A replaced terminal flushes its output on exit; those lines would end the replay skip of the new one.
      if (this.child === child) this.feed(chunk);
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => this.child === child && this.note(chunk));
    child.on("error", (err) => this.note(`terminal error: ${err.message}`));
    child.on("exit", (code) => {
      clearTimeout(fallback);
      clearInterval(kick);
      this.note(`terminal exited (${code ?? "signal"})`);
      if (this.child === child) this.child = null;
      this.connected = false;
      this.events.emit("change");
    });
  }

  /** Feed raw terminal output (exposed for tests). */
  feed(chunk: string): void {
    this.lastData = Date.now();
    const lines = (this.partial + chunk).split(/\r?\n/);
    this.partial = lines.pop() ?? "";
    let added = false;
    for (const raw of lines) added = this.line(raw) || added;
    if (added) this.events.emit("change");
  }

  private line(raw: string): boolean {
    const parsed = parseSysmonLine(raw);
    if (!parsed) {
      const text = stripAnsi(raw).replace(/^[^\s>]*>/, "").trim();
      if (!text) return false;
      // Continuation of a multi-line message once connected; terminal chatter before that.
      const last = this.entries[this.entries.length - 1];
      if (this.connected && last && !this.skipUntil) {
        last.text += "\n" + text;
        return true;
      }
      this.note(text);
      return false;
    }
    this.connected = true;
    if (this.skipUntil) {
      const ms = timeMs(parsed.time);
      if (ms < this.skipUntil.ms) return false;
      if (ms === this.skipUntil.ms) {
        if (parsed.text === this.skipUntil.text) this.skipUntil = null;
        return false;
      }
      this.skipUntil = null;
    }
    this.entries.push({ seq: ++this.seq, ...parsed });
    if (this.entries.length > this.opts.capacity) this.entries.splice(0, this.entries.length - this.opts.capacity);
    return true;
  }

  private note(text: string): void {
    for (const l of text.split(/\r?\n/).map((s) => stripAnsi(s).trim()).filter(Boolean)) {
      this.terminalLog.push(l);
      if (this.terminalLog.length > 30) this.terminalLog.shift();
    }
  }

  /** Entries with seq > after (all when undefined). */
  since(after?: number): SysmonEntry[] {
    if (after === undefined) return this.entries.slice();
    const first = this.entries.findIndex((e) => e.seq > after);
    return first < 0 ? [] : this.entries.slice(first);
  }

  /** Resolve when new entries arrive, the terminal exits, or after `ms`. */
  waitForChange(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.events.off("change", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.events.on("change", done);
    });
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export interface SysmonFilter {
  severity?: Severity;
  contains?: string;
  match?: RegExp;
  sources?: string[];
}

const RANK: Record<Severity, number> = { info: 0, warning: 1, error: 2 };

export function filterEntries(entries: SysmonEntry[], f: SysmonFilter): SysmonEntry[] {
  const needle = f.contains?.toLowerCase();
  const sources = f.sources?.map((s) => s.toLowerCase());
  return entries.filter(
    (e) =>
      (!f.severity || RANK[e.severity] >= RANK[f.severity]) &&
      (!needle || e.text.toLowerCase().includes(needle) || e.source.toLowerCase().includes(needle)) &&
      (!f.match || f.match.test(e.text)) &&
      (!sources || sources.includes(e.source.toLowerCase())),
  );
}

export interface CollapsedEntry extends SysmonEntry {
  /** How many consecutive identical lines this one stands for (only when > 1). */
  repeated?: number;
  /** Time of the last of the repeated lines. */
  lastTime?: string;
}

/** Merge runs of identical consecutive lines (same source and text) into one with a count. */
export function collapseRepeats(entries: SysmonEntry[]): CollapsedEntry[] {
  const out: CollapsedEntry[] = [];
  for (const e of entries) {
    const prev = out[out.length - 1];
    if (prev && prev.source === e.source && prev.text === e.text && prev.severity === e.severity) {
      prev.repeated = (prev.repeated ?? 1) + 1;
      prev.lastTime = e.time;
      prev.seq = e.seq;
      continue;
    }
    out.push({ ...e });
  }
  return out;
}

const SEV_TAG: Record<Severity, string> = { error: "E", warning: "W", info: "I" };

export function formatLine(e: CollapsedEntry): string {
  const rep = e.repeated ? ` (x${e.repeated} until ${e.lastTime})` : "";
  return `#${e.seq} ${e.time} [${SEV_TAG[e.severity]}] ${e.source}: ${e.text}${rep}`;
}

export function defaultSystemMonitor(env: NodeJS.ProcessEnv = process.env): SystemMonitor {
  const capacity = Number(env.GMA3_SYSMON_BUFFER) || 10000;
  return new SystemMonitor({
    terminal: findTerminal(env),
    host: env.GMA3_SYSMON_HOST || env.GMA3_BRIDGE_HOST || "127.0.0.1",
    capacity,
  });
}

export const registerSystemMonitorTools: RegisterTools = (server, ctx) => {
  const monitor = defaultSystemMonitor();
  const others = new Map<string, SystemMonitor>();
  process.once("exit", () => {
    monitor.stop();
    for (const m of others.values()) m.stop();
  });
  systemMonitorTools(monitor, (host) => {
    let m = others.get(host);
    if (!m) others.set(host, (m = new SystemMonitor({ ...monitor.opts, host })));
    return m;
  })(server, ctx);
};

/**
 * The tool over a given default monitor (tests pass one fed by hand); `forHost` gives the monitor of another
 * station when a call names a host.
 */
export function systemMonitorTools(defaultMonitor: SystemMonitor, forHost?: (host: string) => SystemMonitor): RegisterTools {
  return (server) => {
    server.registerTool(
      "gma3_system_monitor",
      {
        title: "Read the System Monitor",
        description:
          "Read-only: the station's System Monitor (warnings, errors, show loads, network, DMX/RDM, plugin and Lua messages, feedback on commands), through MA's terminal client (bin/app_terminal sysmon). " +
          "Works without the bridge and without gma3_lua. The first call connects and returns the replayed history; entries carry a seq that only grows. " +
          "host reads another station in the MA network (any console, onPC or NPU reachable by IP), not only the local one. " +
          "Pass after = the lastSeq of the previous result to get only what is new since then, and wait_ms to wait server-side for new lines (use it after gma3_command to see what the console logged; never poll in a loop). " +
          "Filter by severity (error, warning: red and yellow lines), contains (text or source), match (regex on the text) and sources (task names like App, MainTask, WebServer). " +
          "Consecutive identical lines are collapsed into one with a count unless collapse is false.",
        inputSchema: {
          after: z.number().int().min(0).optional().describe("Only entries with seq greater than this (lastSeq of an earlier result)"),
          tail: z.number().int().min(1).max(2000).optional().describe("At most this many of the newest matching entries (default 100)"),
          severity: z.enum(["error", "warning", "info"]).optional().describe("Minimum severity: error = red lines only, warning = yellow and red"),
          contains: z.string().optional().describe("Case-insensitive substring of the text or the source"),
          match: z.string().optional().describe("JavaScript regular expression tested on the text (case-insensitive)"),
          sources: z.array(z.string()).optional().describe("Only these source tasks, e.g. ['App','MainTask']"),
          wait_ms: z.number().int().min(0).max(60000).optional().describe("With nothing matching yet, wait up to this long for new matching lines (default 0)"),
          collapse: z.boolean().optional().describe("Merge consecutive identical lines (default true)"),
          format: z.enum(["lines", "json"]).optional().describe("lines (default): one compact string per entry; json: objects"),
          reconnect: z.boolean().optional().describe("Restart the terminal connection first (e.g. after onPC was restarted)"),
          host: z.string().optional().describe("IP of another station in the MA network (console, onPC, NPU); default GMA3_SYSMON_HOST. Each host keeps its own connection, buffer and seq"),
        },
        annotations: { readOnlyHint: true },
      },
      async (args) => {
        const monitor = args.host && args.host !== defaultMonitor.opts.host && forHost ? forHost(args.host) : defaultMonitor;
        let match: RegExp | undefined;
        if (args.match) {
          try {
            match = new RegExp(args.match, "i");
          } catch (err) {
            return { content: [{ type: "text", text: `invalid regex: ${(err as Error).message}` }], isError: true };
          }
        }
        try {
          if (args.reconnect) monitor.restart();
          await monitor.ensureStarted();
        } catch (err) {
          return { content: [{ type: "text", text: (err as Error).message }], isError: true };
        }
        const filter: SysmonFilter = { severity: args.severity, contains: args.contains, match, sources: args.sources };
        let found = filterEntries(monitor.since(args.after), filter);
        const deadline = Date.now() + (args.wait_ms ?? 0);
        while (found.length === 0 && Date.now() < deadline && monitor.running) {
          await monitor.waitForChange(deadline - Date.now());
          found = filterEntries(monitor.since(args.after), filter);
        }
        const status = monitor.status();
        const tail = args.tail ?? 100;
        const items = args.collapse === false ? found : collapseRepeats(found);
        const shown = items.slice(-tail);
        const result: Record<string, unknown> = {
          ...status,
          matched: found.length,
          returned: shown.length,
          truncated: shown.length < items.length,
          entries: args.format === "json" ? shown : shown.map(formatLine),
        };
        if (!status.connected) result.terminalLog = monitor.terminalLog.slice(-10);
        if (!status.connected) result.note = "not connected to the station's System Monitor; terminalLog has the terminal's last messages";
        return json(result);
      },
    );
  };
}
