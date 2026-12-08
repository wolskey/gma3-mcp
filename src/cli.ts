#!/usr/bin/env node
/**
 * gma3: the MCP server's tools from a terminal, in-process, with the same handlers, checks and read-back.
 *
 *   gma3 list                                   every tool with its title
 *   gma3 help <tool>                            description and input schema (JSON Schema)
 *   gma3 <tool> --json '{"sequence":1}'         run a tool with JSON arguments
 *   gma3 <tool> --file args.json                ... arguments from a file ("-" reads stdin)
 *   gma3 <tool> --sequence 1 --name "Intro"     ... or as --key value pairs (values parsed as JSON when they are)
 *
 * Options: --raw prints the tool's text as is (default: pretty JSON). Exit status 1 when the tool reports an error,
 * 2 on a usage error. The connection settings are the server's (GMA3_BRIDGE_HOST / _PORT, GMA3_OSC_*, ...): see
 * docs/reference.md. The console must run the bridge plugin for most tools; gma3_command and gma3_terminal_command
 * also reach it without the plugin (app_terminal / OSC).
 */
import { z } from "zod";
import { parseCliArgs } from "./cliargs.js";

(globalThis as { __GMA3_CLI__?: boolean }).__GMA3_CLI__ = true;

const USAGE = `usage: gma3 list | gma3 help <tool> | gma3 <tool> [--json '{...}' | --file f.json | --key value ...] [--raw]`;

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (!argv.length || argv[0] === "--help" || argv[0] === "-h") {
    console.log(USAGE);
    return argv.length ? 0 : 2;
  }
  await import("./index.js");
  const { toolRegistry } = await import("./registry.js");
  if (argv[0] === "list") {
    for (const t of toolRegistry.list()) console.log(`${t.name.padEnd(34)} ${t.title ?? ""}`);
    return 0;
  }
  if (argv[0] === "help") {
    const t = argv[1] ? toolRegistry.get(argv[1].startsWith("gma3_") ? argv[1] : `gma3_${argv[1]}`) : undefined;
    if (!t) {
      console.error(argv[1] ? `unknown tool ${argv[1]}` : USAGE);
      return 2;
    }
    const schema = t.inputSchema ? (t.inputSchema instanceof z.ZodType ? t.inputSchema : z.object(t.inputSchema as Record<string, z.ZodTypeAny>)) : undefined;
    console.log(`${t.name}: ${t.title ?? ""}\n\n${t.description ?? ""}\n`);
    if (schema) console.log(JSON.stringify(z.toJSONSchema(schema, { unrepresentable: "any" }), null, 2));
    return 0;
  }
  const parsed = parseCliArgs(argv);
  if (parsed.error) {
    console.error(parsed.error);
    return 2;
  }
  const name = parsed.tool!.startsWith("gma3_") ? parsed.tool! : `gma3_${parsed.tool}`;
  if (!toolRegistry.has(name)) {
    console.error(`unknown tool ${parsed.tool} (gma3 list shows them)`);
    return 2;
  }
  const res = await toolRegistry.call(name, parsed.args);
  console.log(parsed.raw || typeof res.result === "string" ? res.text : JSON.stringify(res.result, null, 2));
  return res.isError ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  },
);
