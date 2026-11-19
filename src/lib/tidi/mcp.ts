import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { getConfig } from "../config";
import type { ToolDef, ToolProvider } from "./types";

const MAX_RESULT_CHARS = 30_000;
const READ_ONLY_PREFIX = /^(get|list|search|find|read|query|count|fetch|describe|show)[_-]/i;

export type McpTool = {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
};

/**
 * The LLM must never be able to change tickets. If TIDI_MCP_ALLOWED_TOOLS is
 * set, only those tools are exposed; otherwise only tools that declare
 * themselves read-only or are clearly named as lookups.
 */
export function isAllowed(tool: McpTool, allowList: string[]): boolean {
  if (allowList.length) return allowList.includes(tool.name);
  return tool.annotations?.readOnlyHint === true || READ_ONLY_PREFIX.test(tool.name);
}

/** Opens an MCP client to TiDi (streamable HTTP with Bearer token, or a local stdio process). */
export async function connectTidiMcp(): Promise<Client> {
  const cfg = getConfig();
  const client = new Client({ name: "netcup-analytics-cockpit", version: "0.1.0" });
  if (cfg.TIDI_MCP_URL) {
    const headers: Record<string, string> = {};
    if (cfg.TIDI_TOKEN) headers.Authorization = `Bearer ${cfg.TIDI_TOKEN}`;
    await client.connect(new StreamableHTTPClientTransport(new URL(cfg.TIDI_MCP_URL), { requestInit: { headers } }));
  } else if (cfg.TIDI_MCP_COMMAND) {
    await client.connect(new StdioClientTransport({ command: cfg.TIDI_MCP_COMMAND, args: cfg.TIDI_MCP_ARGS }));
  } else {
    throw new Error("Set TIDI_MCP_URL (remote) or TIDI_MCP_COMMAND (local) in .env.local");
  }
  return client;
}

export class McpToolProvider implements ToolProvider {
  private constructor(
    private client: Client,
    private allowed: Set<string>,
    private tools: ToolDef[],
  ) {}

  static async connect(): Promise<McpToolProvider> {
    const cfg = getConfig();
    const client = await connectTidiMcp();

    const { tools } = (await client.listTools()) as { tools: McpTool[] };
    const exposed = tools.filter((t) => isAllowed(t, cfg.TIDI_MCP_ALLOWED_TOOLS));
    const hidden = tools.filter((t) => !exposed.includes(t)).map((t) => t.name);
    if (hidden.length) console.info(JSON.stringify({ event: "mcp_tools_hidden", tools: hidden }));

    return new McpToolProvider(
      client,
      new Set(exposed.map((t) => t.name)),
      exposed.map((t) => ({ name: t.name, description: t.description ?? "", inputSchema: t.inputSchema })),
    );
  }

  async listTools() {
    return this.tools;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<string> {
    if (!this.allowed.has(name)) throw new Error(`Tool ${name} is not allowed`);
    const result = (await this.client.callTool({ name, arguments: args })) as {
      content?: { type: string; text?: string }[];
      isError?: boolean;
    };
    const text = (result.content ?? [])
      .map((c) => (c.type === "text" ? c.text : `[${c.type}]`))
      .join("\n");
    const out = result.isError ? `Fehler: ${text}` : text;
    return out.length > MAX_RESULT_CHARS ? `${out.slice(0, MAX_RESULT_CHARS)}\n…(gekürzt)` : out;
  }

  async close() {
    await this.client.close();
  }
}
