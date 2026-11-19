import { getConfig } from "../config";
import { TEAMS, type Team } from "../teams";
import { ApiToolProvider } from "./api-tools";
import { McpToolProvider } from "./mcp";
import { MockToolProvider } from "./mock";
import type { ToolProvider } from "./types";

/**
 * Opens a TiDi tool provider for the given teams. Callers must `close()` it.
 * Note: in MCP mode the team scope is only passed to the LLM as context –
 * hard enforcement needs TiDi tools that accept a team/queue filter (see README).
 */
export async function openTidi(teams: readonly Team[]): Promise<ToolProvider> {
  return getConfig().TIDI_MODE === "mcp" ? McpToolProvider.connect() : new MockToolProvider(teams);
}

/**
 * Tools for the question field (ASK_TOOLS). With `api` the team is enforced by the
 * server: every tool is bound to the lead's selected team.
 */
export async function openAskTools(teams: Team[]): Promise<ToolProvider> {
  switch (getConfig().ASK_TOOLS) {
    case "api":
      return new ApiToolProvider(teams);
    case "mcp":
      return McpToolProvider.connect();
    default:
      // Sample data has no system-wide view; "all" falls back to both sample teams
      return new MockToolProvider(teams.length ? teams : [...TEAMS]);
  }
}

export type { ToolDef, ToolProvider } from "./types";
