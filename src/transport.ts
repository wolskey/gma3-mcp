/**
 * Command transports besides the bridge plugin, for gma3_command:
 *
 *   bridge    the Lua plugin (default): feedback, and every structured tool's checks and read-back.
 *   terminal  MA's terminal client (bin/app_terminal cmdline <ip>, src/tools/terminal.ts): no plugin needed, returns the
 *             text the station printed (OK, errors, List output). It is a SEPARATE user session on the station: a
 *             command that enters the patch from it makes the GUI session report "Multi user access conflict"
 *             (onPC 2.5.1, 2026-12-04), and a ChangeDestination refused there can later land in the GUI session.
 *             Patch commands are therefore refused on this transport.
 *   osc       /cmd over UDP (GMA3_OSC_*): fire-and-forget, no feedback.
 *
 * auto: the bridge; when it cannot be reached BEFORE the command was sent, the terminal (when app_terminal is
 * installed), else OSC. A command the bridge may already have run is never resent.
 */
import { findTerminal } from "./tools/sysmon.js";
import { terminalHost, terminalSession, type CommandAnswer } from "./tools/terminal.js";

/** Commands that open or edit the patch: refused on the terminal transport (Multi user access conflict). */
const PATCH_COMMAND = /(^|\s|;)(ChangeDestination|Patch|LiveSetup|EditSetup)\b|^\s*(Import|Delete|Store|Move|Copy|Insert)\s+(Fixture|FixtureType|Stage|DMXMode)s?\b/i;

export function isPatchCommand(command: string): boolean {
  return PATCH_COMMAND.test(command);
}

/** Warnings for commands with a known bad outcome on onPC 2.5.1, whatever the transport. */
export function commandWarnings(command: string): string[] {
  const out: string[] = [];
  if (/^\s*Copy\s+Preset\b/i.test(command)) {
    out.push(
      "Copy Preset produced INCOMPLETE copies on onPC 2.5.1 (parts of the subfixture data were lost), and \"At 21.7 Thru 21.10\" copied into a longer range than asked. " +
        "Store the preset again from its content instead (gma3_store_look_preset or gma3_store_preset with presets), and check the copy with gma3_preset.",
    );
  }
  if (/\bSequence\s+\d+\s+Cue\s+0(\s|$)|\b\d+(\.\d+)+\.0(\s|$)/i.test(command)) {
    out.push("\"Cue 0\" / an address ending in .0 is not the OffCue: on onPC 2.5.1 it hit cue 1. Use the ref \"Sequence N OffCue\" (gma3_set_property / gma3_get_object) for the OffCue.");
  }
  return out;
}

export function terminalAvailable(): boolean {
  return findTerminal() !== null;
}

/** Run one command line through the station's Cmdline protocol (app_terminal). */
export async function sendViaTerminal(command: string, opts: { host?: string; timeoutMs?: number } = {}): Promise<{ answer: CommandAnswer; host: string }> {
  if (isPatchCommand(command)) {
    throw new Error(
      `"${command}" opens or edits the patch; through the terminal transport it runs in a second user session and the GUI session then reports "Multi user access conflict". ` +
        "Run it through the bridge (the plugin started in the GUI session: gma3_start_bridge over OSC, or Plugin \"gma3_mcp_bridge\" typed in onPC), or use the gma3_patch_* tools.",
    );
  }
  const host = opts.host ?? terminalHost();
  const [answer] = await terminalSession(host).run([command], opts.timeoutMs ?? 10000);
  if (!answer) throw new Error(`no answer from the terminal session on ${host}`);
  return { answer, host };
}

/** The station's printed answer as feedback: error lines decide. */
export function terminalFeedback(output: string): { ok: boolean; text: string } {
  const text = output.trim();
  const bad = /\b(Error|Illegal|Syntax error|not found|Not possible|Failed|Cannot)\b/i.test(text);
  return { ok: !bad, text };
}
