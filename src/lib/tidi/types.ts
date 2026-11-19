export type ToolDef = {
  name: string;
  description: string;
  /** JSON Schema of the arguments */
  inputSchema: Record<string, unknown>;
};

/**
 * What the LLM can use to look things up in TiDi. Implemented by the real
 * MCP server and by the built-in mock.
 */
export interface ToolProvider {
  listTools(): Promise<ToolDef[]>;
  /** Returns the tool result as text (usually JSON) for the LLM */
  callTool(name: string, args: Record<string, unknown>): Promise<string>;
  close(): Promise<void>;
}
