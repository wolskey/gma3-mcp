/** Argument parsing of the gma3 CLI (src/cli.ts). */
import { readFileSync } from "node:fs";

export function parseCliArgs(argv: string[]): { tool?: string; args: Record<string, unknown>; raw: boolean; dryRun?: boolean; error?: string } {
  const [tool, ...rest] = argv;
  const args: Record<string, unknown> = {};
  let raw = false;
  let dryRun = false;
  const value = (s: string): unknown => {
    try {
      return JSON.parse(s);
    } catch {
      return s;
    }
  };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--raw") {
      raw = true;
      continue;
    }
    if (a === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (a === "--json" || a === "--file") {
      const v = rest[++i];
      if (v === undefined) return { tool, args, raw, error: `${a} needs a value` };
      let text = v;
      if (a === "--file") text = readFileSync(v === "-" ? 0 : v, "utf8");
      let obj: unknown;
      try {
        obj = JSON.parse(text);
      } catch (e) {
        return { tool, args, raw, error: `${a}: not JSON (${(e as Error).message})` };
      }
      if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return { tool, args, raw, error: `${a}: the arguments must be a JSON object` };
      Object.assign(args, obj);
      continue;
    }
    const m = a.match(/^--([A-Za-z0-9_]+)(?:=(.*))?$/);
    if (!m) return { tool, args, raw, error: `unexpected argument ${JSON.stringify(a)} (use --key value or --json '{...}')` };
    if (m[2] !== undefined) args[m[1]] = value(m[2]);
    else {
      const next = rest[i + 1];
      if (next === undefined || next.startsWith("--")) args[m[1]] = true;
      else args[m[1]] = value(rest[++i]);
    }
  }
  return { tool, args, raw, ...(dryRun ? { dryRun } : {}) };
}
