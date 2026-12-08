/**
 * The command line of any station in the MA network, through MA's terminal client.
 *
 *   gma3_terminal_command   run command lines on a station by IP and return the text the console printed
 *                           (List output, errors, OK feedback): the grandMA3 counterpart of grandMA2's telnet
 *
 * `bin/app_terminal cmdline <ip>` opens the station's Cmdline protocol: it prints a banner and a prompt
 * ("Admin[Fixture]>"), takes one command per line and prints the command's output before the next prompt. This
 * needs neither the bridge plugin nor the same computer: any console, onPC or NPU reachable by IP will do.
 *
 * Contract:
 *   - Commands are sent as typed and are not checked or read back (like gma3_command). The answer is everything
 *     the station printed until its next prompt; complete:false when the prompt did not come back in time (a
 *     command waiting for a pop-up, a long List), in which case the command may still be running.
 *   - One session per host, kept open; commands to a host run one after another.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import path from "node:path";
import { z } from "zod";
import { json, type RegisterTools } from "./context.js";
import { KICK_MS, TERMINAL_READY_MS, findTerminal, stripAnsi } from "./sysmon.js";

/** The Cmdline prompt after ANSI stripping: user, then the default keyword in brackets. */
const PROMPT = /(?:^|\n)([^\s\[\]>]+)\[([^\]\n]*)\]>/g;

export interface CommandAnswer {
  command: string;
  output: string;
  complete: boolean;
  /** User and default keyword from the prompt that followed the command. */
  user?: string;
  keyword?: string;
}

/** Split terminal text at Cmdline prompts: the text before the first prompt, then each prompt and what follows. */
export function splitAtPrompts(text: string): { before: string; prompts: { user: string; keyword: string; after: string }[] } {
  const clean = stripAnsi(text).replace(/\r/g, "");
  const marks = [...clean.matchAll(PROMPT)];
  if (!marks.length) return { before: clean, prompts: [] };
  const prompts = marks.map((m, i) => {
    const start = (m.index ?? 0) + m[0].length;
    const end = i + 1 < marks.length ? marks[i + 1].index ?? clean.length : clean.length;
    return { user: m[1], keyword: m[2], after: clean.slice(start, end) };
  });
  return { before: clean.slice(0, marks[0].index ?? 0), prompts };
}

export class CmdlineSession {
  private child: ChildProcessWithoutNullStreams | null = null;
  private buffer = "";
  private ready: Promise<void> | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private lastPrompt: { user: string; keyword: string } | null = null;
  private exitNote = "";

  constructor(readonly terminal: string | null, readonly host: string) {}

  get running(): boolean {
    return this.child !== null;
  }

  stop(): void {
    const c = this.child;
    this.child = null;
    this.ready = null;
    if (c && c.exitCode === null) c.kill();
  }

  /** Run commands one after another; each waits for the next prompt (or `timeoutMs`). */
  run(commands: string[], timeoutMs: number): Promise<CommandAnswer[]> {
    const job = this.queue.then(async () => {
      await this.connect(Math.max(timeoutMs, 8000));
      const answers: CommandAnswer[] = [];
      for (const command of commands) {
        const answer = await this.one(command, timeoutMs);
        answers.push(answer);
        if (!answer.complete) break;
      }
      return answers;
    });
    this.queue = job.catch(() => undefined);
    return job;
  }

  private connect(timeoutMs: number): Promise<void> {
    if (this.child && this.ready) return this.ready;
    const exe = this.terminal;
    if (!exe) return Promise.reject(new Error("grandMA3 app_terminal not found; set GMA3_TERMINAL to .../gma3_<version>/bin/app_terminal.exe"));
    this.buffer = "";
    this.exitNote = "";
    const child = spawn(exe, [], { cwd: path.dirname(exe), windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    this.child = child;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c: string) => (this.buffer += c));
    child.stderr.on("data", (c: string) => (this.buffer += c));
    child.on("error", (err) => (this.exitNote = `terminal error: ${err.message}`));
    child.on("exit", (code) => {
      this.exitNote ||= `terminal exited (${code ?? "signal"})`;
      if (this.child === child) {
        this.child = null;
        this.ready = null;
      }
    });
    this.ready = (async () => {
      // The terminal's own prompt first ("Unconnected>"), then the station's prompt after `cmdline`.
      // Never resend: once connected, a second `cmdline ...` would run on the station as a command.
      await this.until(() => this.buffer.includes("Unconnected>"), 5000).catch(() => undefined);
      await sleep(TERMINAL_READY_MS);
      const ok = await this.send(`cmdline ${this.host}`, timeoutMs);
      if (ok) await this.quiet();
      if (!ok) {
        const tail = stripAnsi(this.buffer).split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-6).join(" | ");
        this.stop();
        throw new Error(`no command line prompt from ${this.host}${this.exitNote ? ` (${this.exitNote})` : ""}; terminal said: ${tail}`);
      }
      const p = splitAtPrompts(this.buffer).prompts;
      this.lastPrompt = p[p.length - 1];
      this.buffer = "";
    })();
    return this.ready;
  }

  private async one(command: string, timeoutMs: number): Promise<CommandAnswer> {
    const child = this.child;
    if (!child) throw new Error(`terminal to ${this.host} is not running${this.exitNote ? ` (${this.exitNote})` : ""}`);
    this.buffer = "";
    const prompted = await this.send(command.replace(/[\r\n]+/g, " "), timeoutMs);
    // Output may trail the prompt by a moment.
    if (prompted) await this.quiet();
    const { before, prompts } = splitAtPrompts(this.buffer);
    // Output comes after the prompt that was current when the command was sent: it is printed before the next
    // prompt, which the terminal shows at the start of the following line.
    const output = (before + prompts.slice(0, -1).map((p) => p.after).join("")).replace(/^\n+|\s+$/g, "");
    const last = prompts[prompts.length - 1];
    if (last) this.lastPrompt = { user: last.user, keyword: last.keyword };
    const trailing = last?.after.trim();
    return {
      command,
      output: trailing ? (output ? output + "\n" + trailing : trailing) : output,
      complete: prompted,
      user: this.lastPrompt?.user,
      keyword: this.lastPrompt?.keyword,
    };
  }

  /**
   * Write one line and wait for the station's next prompt. app_terminal acts on a line only when more input
   * arrives after it, so empty lines follow until the prompt comes; the station prints nothing for those.
   */
  private async send(line: string, timeoutMs: number): Promise<boolean> {
    const child = this.child;
    if (!child) return false;
    child.stdin.write(line + "\n");
    const kick = setInterval(() => this.child === child && child.stdin.write("\n"), KICK_MS);
    try {
      await this.until(() => splitAtPrompts(this.buffer).prompts.length > 0, timeoutMs);
      return true;
    } catch {
      return false;
    } finally {
      clearInterval(kick);
    }
  }

  /** Wait until no output has arrived for 150 ms. */
  private async quiet(): Promise<void> {
    let len = -1;
    while (len !== this.buffer.length) {
      len = this.buffer.length;
      await sleep(150);
    }
  }

  private async until(cond: () => boolean, ms: number): Promise<void> {
    const deadline = Date.now() + ms;
    while (!cond()) {
      if (!this.child) throw new Error("terminal exited");
      if (Date.now() >= deadline) throw new Error("timeout");
      await sleep(25);
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** One Cmdline session per host for the whole server (gma3_terminal_command and gma3_command's terminal transport). */
const sessions = new Map<string, CmdlineSession>();
let exitHooked = false;

export function terminalHost(): string {
  return process.env.GMA3_SYSMON_HOST || process.env.GMA3_BRIDGE_HOST || "127.0.0.1";
}

export function terminalSession(host: string = terminalHost()): CmdlineSession {
  if (!exitHooked) {
    exitHooked = true;
    process.once("exit", () => {
      for (const s of sessions.values()) s.stop();
    });
  }
  let s = sessions.get(host);
  if (!s) sessions.set(host, (s = new CmdlineSession(findTerminal(), host)));
  return s;
}

export const registerTerminalTools: RegisterTools = (server) => {
  const defaultHost = terminalHost();
  const session = terminalSession;

  server.registerTool(
    "gma3_terminal_command",
    {
      title: "Run commands on a station over the network",
      description:
        "Run grandMA3 command lines on any station in the MA network by IP (console, onPC, NPU; default the local one) through MA's terminal client (bin/app_terminal cmdline), " +
        "and return the text the station printed for each: List output (List Sequence, List Fixture, List Preset ..., the tables the command line history shows), OK/Error feedback. " +
        "The grandMA3 counterpart of grandMA2 telnet: needs neither the bridge plugin nor the same computer. " +
        "Commands are NOT checked or read back; prefer the structured tools for programming on the local station and use this for reading List output, for remote stations and when the bridge is down. " +
        "complete:false means the station's prompt did not come back in time (pop-up waiting, long output) and later commands of the call were not sent.",
      inputSchema: {
        commands: z.array(z.string().min(1)).min(1).max(50).describe("Command lines as typed, run in order, e.g. ['List Sequence','List Fixture 1 Thru 10']"),
        host: z.string().optional().describe("IP of the station (default GMA3_SYSMON_HOST / GMA3_BRIDGE_HOST / 127.0.0.1)"),
        timeout_ms: z.number().int().min(500).max(120000).optional().describe("Per command, wait for the next prompt this long (default 10000)"),
        max_chars: z.number().int().min(200).max(200000).optional().describe("Truncate each output to this many characters (default 20000)"),
        reconnect: z.boolean().optional().describe("Close and reopen the session first"),
      },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    async (args) => {
      const host = args.host || defaultHost;
      const s = session(host);
      if (args.reconnect) s.stop();
      const maxChars = args.max_chars ?? 20000;
      try {
        const answers = await s.run(args.commands, args.timeout_ms ?? 10000);
        const results = answers.map((a) =>
          a.output.length > maxChars ? { ...a, output: a.output.slice(0, maxChars), truncated: true } : a,
        );
        const notSent = args.commands.slice(answers.length);
        const incomplete = answers.some((a) => !a.complete);
        const value: Record<string, unknown> = { host, results };
        if (notSent.length) value.notSent = notSent;
        return { ...json(value), ...(incomplete ? { isError: true } : {}) };
      } catch (err) {
        return { content: [{ type: "text", text: `${host}: ${(err as Error).message}` }], isError: true };
      }
    },
  );
};
