import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ApiContext } from "../api/data";
import { getCubeMetadataForApi, listCubesForApi, queryCubeForApi } from "../api/cubes";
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

  // LOW-risk, read-only, team-scoped, aggregated Cube tools (no drillthrough, no writes, no LLM).
  server.tool(
    "list_cubes",
    "Listet alle verfügbaren OLAP-Cubes inkl. Dimensionen, Kennzahlen und perPerson-Flag auf (Scope: cubes).",
    {},
    async () => {
      try {
        return text(await listCubesForApi(ctx));
      } catch (err) {
        return errorText(err);
      }
    },
  );

  server.tool(
    "get_cube_metadata",
    "Liefert das Schema (Dimensionen, Hierarchien, Kennzahlen) eines OLAP-Cubes (Scope: cubes).",
    { cubeId: z.string().min(1).describe("ID des Cubes (z. B. eingang, queues, mitarbeiter)") },
    async ({ cubeId }) => {
      try {
        return text(await getCubeMetadataForApi(ctx, cubeId));
      } catch (err) {
        return errorText(err);
      }
    },
  );

  server.tool(
    "query_cube",
    "Führt eine strukturierte v1/v2-Cube-Abfrage aggregiert und rollen-/team-gefiltert aus (Scope: cubes, kein Drillthrough).",
    {
      cube: z.string().min(1).describe("ID des Cubes"),
      query: z.record(z.unknown()).describe("Strukturierte Cube-Query (v1 oder v2 mit measures, rows, columns, filters, ...)"),
    },
    async ({ cube, query }) => {
      try {
        return text(await queryCubeForApi(ctx, { cube, query }));
      } catch (err) {
        return errorText(err);
      }
    },
  );

  return server;
}
