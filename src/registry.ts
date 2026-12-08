/**
 * Every registered tool by name, so the same handlers run from three places:
 *   - the MCP server (stdio), as before;
 *   - composite tools (gma3_store_look_preset, gma3_build_song_show, ...) that call the structured tools step by step
 *     instead of re-implementing them, each step with that tool's own checks and read-back;
 *   - the terminal CLI (src/cli.ts: `gma3 <tool> --json '{...}'`).
 *
 * A call validates its arguments with the tool's zod input schema exactly as the SDK would, then runs the handler.
 * The handlers take this server's mutation lock themselves; a composite tool therefore never holds the lock while it
 * calls another tool (the lock is not reentrant), and another client's mutation can run between two of its steps.
 */
import { z } from "zod";

export interface ToolResultLike {
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
}

export interface RegisteredTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: unknown;
  handler: (...args: unknown[]) => unknown;
}

export interface InvokeResult {
  /** The tool's JSON result (its text parsed), or the text when it is not JSON. */
  result: any;
  isError: boolean;
  text: string;
}

export type Invoke = (name: string, args: Record<string, unknown>) => Promise<InvokeResult>;

function schemaOf(inputSchema: unknown): z.ZodTypeAny | undefined {
  if (!inputSchema) return undefined;
  if (inputSchema instanceof z.ZodType) return inputSchema;
  return z.object(inputSchema as Record<string, z.ZodTypeAny>);
}

export function parseToolText(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export class ToolRegistry {
  private readonly tools = new Map<string, RegisteredTool>();

  add(tool: RegisteredTool): void {
    this.tools.set(tool.name, tool);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  get(name: string): RegisteredTool | undefined {
    return this.tools.get(name);
  }

  list(): RegisteredTool[] {
    return [...this.tools.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Validate with the tool's schema and run its handler; the text result is parsed as JSON when it is JSON. */
  async call(name: string, args: Record<string, unknown>): Promise<InvokeResult> {
    const tool = this.tools.get(name);
    if (!tool) throw new Error(`unknown tool ${name}`);
    const schema = schemaOf(tool.inputSchema);
    let input: unknown = args;
    if (schema) {
      const parsed = schema.safeParse(args);
      if (!parsed.success) {
        const msg = `input validation failed for ${name}: ${parsed.error.message}`;
        return { result: msg, isError: true, text: msg };
      }
      input = parsed.data;
    }
    const res = (await tool.handler(input, {})) as ToolResultLike;
    const text = (res?.content ?? []).map((c) => c.text ?? "").join("\n");
    return { result: parseToolText(text), isError: res?.isError === true, text };
  }

  /** The registry as the composite tools take it. */
  get invoke(): Invoke {
    return (name, args) => this.call(name, args);
  }
}

/** The server's registry (filled by index.ts as tools register). */
export const toolRegistry = new ToolRegistry();
