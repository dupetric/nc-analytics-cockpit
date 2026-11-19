import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ApiContext } from "../api/data";
import {
  ApiError,
  getActionsForUser,
  getForecastForUser,
  getReportForUser,
  getSituationForUser,
  getTeamStatsForUser,
} from "../api/data";

/*
 * Read-only MCP tools (Issue #10). Every tool is a thin wrapper over the shared
 * read service (`src/lib/api/data.ts`) and therefore applies the same strict
 * scope/role checks as the UI and the API. Tools are bound to one ApiContext
 * (user + token scopes) at request time – stateless per HTTP request.
 */

function text(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) },
    ],
  };
}

function errorText(err: unknown) {
  const message = err instanceof ApiError ? err.message : "Interner Fehler";
  return {
    content: [{ type: "text" as const, text: JSON.stringify({ error: message }, null, 2) }],
    isError: true,
  };
}

const optionalScope = { scope: z.string().optional().describe("technical | basic | both | all") };
const teamParam = { team: z.string().optional().describe("basic oder technical") };

export function buildMcpServer(ctx: ApiContext): McpServer {
  const server = new McpServer({
    name: "netcup-analytics-cockpit",
    version: "0.1.0",
  });

  server.tool(
    "get_situation",
    "Überblick/Lage für einen Scope: KPIs (Tag/7d/30d), KI-Antworten, Wochenfluss. Personen-Bezug wird bei Fehlen von Berechtigungen entfernt.",
    optionalScope,
    async ({ scope }) => {
      try {
        return text(await getSituationForUser(ctx, scope));
      } catch (err) {
        return errorText(err);
      }
    },
  );

  server.tool(
    "get_actions",
    "Handlungsbedarf-Findings (mit Schwellenwert) für einen Scope – dringlichste zuerst.",
    optionalScope,
    async ({ scope }) => {
      try {
        return text(await getActionsForUser(ctx, scope));
      } catch (err) {
        return errorText(err);
      }
    },
  );

  server.tool(
    "get_team_stats",
    "Teamstatistik: pro Mitglied für ein Team (nur mit Berechtigung), pro TiDi-Team für 'Alle Teams'.",
    optionalScope,
    async ({ scope }) => {
      try {
        return text(await getTeamStatsForUser(ctx, scope));
      } catch (err) {
        return errorText(err);
      }
    },
  );

  server.tool(
    "get_report",
    "Neuester gespeicherter Report eines Teams (basic | technical).",
    teamParam,
    async ({ team }) => {
      try {
        return text(await getReportForUser(ctx, team));
      } catch (err) {
        return errorText(err);
      }
    },
  );

  server.tool(
    "get_forecast",
    "Prognose (damped linearer Trend, 80 %-Band) über geschlossene Tickets, 6 Wochen voraus.",
    optionalScope,
    async ({ scope }) => {
      try {
        return text(await getForecastForUser(ctx, scope));
      } catch (err) {
        return errorText(err);
      }
    },
  );

  return server;
}
