import { mockSnapshot } from "../report/mock-data";
import { isTeam, type Team } from "../teams";
import type { ToolDef, ToolProvider } from "./types";

const teamArg = {
  type: "object",
  properties: { team: { type: "string", enum: ["basic", "technical"] } },
  required: ["team"],
} as const;

const TOOLS: ToolDef[] = [
  { name: "get_team_kpis", description: "Kennzahlen eines Teams (offene Tickets, Eingang/geschlossen, Erstantwortzeit) für letzten Werktag, 7 und 30 Tage.", inputSchema: teamArg },
  { name: "get_open_tickets_by_queue", description: "Offene Tickets je Queue mit Altersverteilung (<24 h, 24–48 h, >48 h).", inputSchema: teamArg },
  { name: "get_ticket_flow", description: "Eingang und Abschlüsse pro Kalenderwoche (8 Wochen) plus Prognose mit 80-%-Band und Wochenkapazität.", inputSchema: teamArg },
  { name: "get_agent_stats", description: "Pro Mitarbeiter der letzten 30 Werktage: Worklogs pro Anwesenheitstag, Wiedereröffnungsquote in %, zugewiesene offene Tickets der letzten 5 Tage. Enthält den Team-Median.", inputSchema: teamArg },
  { name: "get_alerts", description: "Automatisch erkannte Auffälligkeiten (Rückstau, SLA-Verletzungen, Ausreißer) eines Teams.", inputSchema: teamArg },
];

/** Answers tool calls from the built-in sample data, so the full LLM loop works without TiDi. */
export class MockToolProvider implements ToolProvider {
  /** @param allowedTeams teams the signed-in user may see – other teams are refused */
  constructor(private allowedTeams: readonly Team[]) {}

  async listTools() {
    return TOOLS;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<string> {
    const team = isTeam(args.team) ? args.team : this.allowedTeams[0];
    if (!this.allowedTeams.includes(team)) throw new Error(`Kein Zugriff auf ${team}`);
    const s = mockSnapshot(team);
    const data: Record<string, unknown> = {
      get_team_kpis: { dataAsOf: s.dataAsOf, kpis: s.kpis },
      get_open_tickets_by_queue: { openByQueue: s.openByQueue, channelsLastWorkday: s.channels },
      // One row per week so the LLM can't mix up week labels and values
      get_ticket_flow: {
        history: s.flow.incoming.map((incoming, i) => ({ week: s.flow.weeks[i], incoming, closed: s.flow.closed[i] })),
        forecast: s.flow.forecast.map((f, i) => ({ week: s.flow.weeks[s.flow.incoming.length + i], ...f })),
        capacityPerWeek: s.flow.capacityPerWeek,
      },
      get_agent_stats: { period: "letzte 30 Werktage", medianWorklogsPerDay: s.medianWorklogs, members: s.members },
      get_alerts: s.actions.map(({ severity, title, detail }) => ({ severity, title, detail })),
    };
    if (!(name in data)) throw new Error(`Unknown tool ${name}`);
    return JSON.stringify({ source: "mock", result: data[name] });
  }

  async close() {}
}
