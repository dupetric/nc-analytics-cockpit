import { TEAM_LABEL, type Team } from "../teams";
import { tidiGet, tidiTeamId } from "./api";
import { rangeWindows } from "./ai-answers";
import { FORECAST_METHOD, forecast, usableHistory } from "./forecast";
import { berlinDay, weekLabel } from "./situation";
import { ageHours, priorityLabel, queueName, teamActiveTickets, withoutComment, type ActiveTicket } from "./tickets";
import type { ToolDef, ToolProvider } from "./types";

/**
 * Tools for the question field, backed by the TiDi REST API.
 *
 * The team(s) are fixed by the server from the lead's selection: no tool takes a team
 * argument, so the LLM can never read another team's people. With both teams selected,
 * team tools return `{ teams: [...] }`, one result per team. Tools marked
 * "system-wide" cover all teams and contain no per-person data.
 * Ticket texts and customer data are never passed on, only counts.
 */

const TZ = "Europe/Berlin";

type Perf = {
  granularity: "day" | "week";
  buckets: string[];
  members: {
    user: { id: string; displayName: string };
    now: { active: number; waiting: number; maxActive: number };
    answered: (number | null)[];
    closed: (number | null)[];
    reopened: (number | null)[];
    moved: (number | null)[];
  }[];
  totals: { answered: (number | null)[]; closed: (number | null)[]; reopened: (number | null)[]; moved: number[] };
};

type Stats = {
  from: string;
  to: string;
  totals: { answered: number | null; closed: number | null; onlineMs: number | null; pausedMs: number | null };
  members: {
    user: { id: string; displayName: string };
    former: boolean;
    answered: number | null;
    closed: number | null;
    onlineMs: number | null;
    pausedMs: number | null;
  }[];
};

type Overview = {
  team: { id: string; name: string };
  members: {
    id: string;
    displayName: string;
    availability: string;
    openTicketCount: number;
    maxActiveTickets: number;
    waitingTicketCount: number;
  }[];
  statusCounts: Record<string, number>;
};

type AiTotals = { posts: number; ready: number; prompted: number; edited: number };


function countBy<T>(xs: T[], key: (x: T) => string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const x of xs) out[key(x)] = (out[key(x)] ?? 0) + 1;
  return Object.fromEntries(Object.entries(out).sort((a, b) => b[1] - a[1]));
}

const sum = (xs: (number | null)[]) => xs.reduce<number>((a, x) => a + (x ?? 0), 0);
const pct = (part: number, whole: number) => (whole ? Math.round((part / whole) * 1000) / 10 : null);
const hours = (ms: number | null) => (ms == null ? null : Math.round((ms / 3_600_000) * 10) / 10);
const date = (iso: string) => new Intl.DateTimeFormat("de-DE", { dateStyle: "medium", timeZone: TZ }).format(new Date(iso));

function int(v: unknown, min: number, max: number, fallback: number): number {
  const n = typeof v === "number" ? Math.round(v) : Number.parseInt(String(v ?? ""), 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function lookBack(days: number) {
  const to = new Date();
  return { from: new Date(to.getTime() - days * 86_400_000).toISOString(), to: to.toISOString() };
}

const TOOLS: ToolDef[] = [
  {
    name: "get_team_load",
    description:
      "Current load of the lead's team right now: per member availability (online, paused, offline), open Tickets, maximum active Tickets and waiting Tickets, plus the team's Ticket counts by status.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_team_performance",
    description:
      "Performance of the lead's team over the last weeks or days: the team's own numbers per bucket (teamPerBucket – use these for team time series and charts, never add up members) and in total, plus per member: Tickets answered, closed, reopened and moved per bucket and in total, the reopen rate (reopened / closed in %) and current load. Bucket labels (calendar weeks or dates) are ready to use. Use this for time series, rankings and 'who performs best' questions.",
    inputSchema: {
      type: "object",
      properties: {
        granularity: { type: "string", enum: ["week", "day"], description: "Bucket size, default week" },
        count: { type: "integer", minimum: 1, maximum: 12, description: "Number of buckets back from now, default 4" },
      },
    },
  },
  {
    name: "get_team_stats",
    description:
      "Totals of the lead's team for the last N days, per member: Tickets answered and closed, hours online and paused. Former members are flagged.",
    inputSchema: {
      type: "object",
      properties: { days: { type: "integer", minimum: 1, maximum: 90, description: "Look-back window in days, default 30" } },
    },
  },
  {
    name: "get_ai_answers",
    description:
      "AI answers sent to Jira in the last N days, with outcomes: ready = the bot answer was taken over exactly as generated ('wie generiert übernommen'); prompted = the agent had the bot generate the answer again at least once ('neu promptiert'); edited = the agent adjusted the answer slightly by hand before sending ('leicht angepasst'). Prompted and edited can both apply to one answer, so the outcomes do not add up to posts. Without perMember: totals of the whole system (all teams). With perMember=true: one row per member of the lead's team.",
    inputSchema: {
      type: "object",
      properties: {
        days: { type: "integer", minimum: 1, maximum: 90, description: "Look-back window in days, default 30" },
        perMember: { type: "boolean", description: "Break down by member of the lead's team" },
      },
    },
  },
  {
    name: "get_ticket_flow",
    description:
      "System-wide (all teams) Tickets per day or hour: incoming, incoming spam, answered, closed, reopened, moved.",
    inputSchema: {
      type: "object",
      properties: { range: { type: "string", enum: ["24h", "7d", "30d"], description: "Default 7d" } },
    },
  },
  {
    name: "get_queue_overview",
    description: "System-wide (all teams) open Tickets per Queue, with counts by status. Queues without Tickets are left out.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_dashboard",
    description:
      "System-wide (all teams) counts right now, as on TiDi's dashboard: active Tickets (ready or in progress), waiting Tickets, Tickets without a mapped status, number of Teams, Users and Queues, and how many Users are online, paused or offline.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_waiting_tickets",
    description:
      "Active Tickets of the lead's team that are older than minHours and still have no comment – an approximation of 'no first response yet' (TiDi has no first-response time, so always call it 'ohne Kommentar'). Limitation: a Ticket that only has a customer follow-up or an internal note counts as commented and is NOT listed, so the real number of Tickets without a first response can be higher, never lower. Returns counts by Queue, priority and assignment, VIP / SLA-plus flags, and the oldest Tickets with key, Queue, priority, age in hours, Jira status and whether they are assigned. No titles or customer data. Use for questions about Tickets waiting long, backlog age or missing first responses.",
    inputSchema: {
      type: "object",
      properties: {
        minHours: { type: "integer", minimum: 1, maximum: 720, description: "Minimum age in hours, default 4" },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "How many of the oldest Tickets to list, default 15" },
      },
    },
  },
  {
    name: "get_forecast",
    description:
      "Forecast of weekly Ticket numbers for the selection (the selected team(s), or all of TiDi under 'Alle Teams'), computed by the server: history of complete calendar weeks plus a forecast with an 80 % band for the next weeks, starting with the running week. Week labels and numbers are ready to use. metric: closed (geschlossen, default), reopened (wiedereröffnet), incoming (Eingang – only under 'Alle Teams' and only about 4 weeks of history, so less certain). Use for every question about the future, expected volume, trends or 'how could it develop'.",
    inputSchema: {
      type: "object",
      properties: {
        metric: { type: "string", enum: ["closed", "reopened", "incoming"], description: "Default closed" },
        weeks: { type: "integer", minimum: 1, maximum: 8, description: "Weeks to forecast, default 4" },
      },
    },
  },
];

/** Tools without per-person data, the only ones offered when no team is selected ("Alle Teams") */
const SYSTEM_TOOLS = new Set(["get_ai_answers", "get_ticket_flow", "get_queue_overview", "get_dashboard", "get_forecast"]);

function systemToolDefs(): ToolDef[] {
  return TOOLS.filter((t) => SYSTEM_TOOLS.has(t.name)).map((t) =>
    t.name === "get_ai_answers"
      ? {
          ...t,
          description: "AI answers sent to Jira in the last N days, system-wide (all teams), with outcomes: ready = taken over exactly as generated ('wie generiert übernommen'); prompted = the bot was asked to generate it again at least once ('neu promptiert'); edited = slightly adjusted by the agent before sending ('leicht angepasst'). Prompted and edited can both apply, so the outcomes do not add up to posts.",
          inputSchema: { type: "object", properties: { days: { type: "integer", minimum: 1, maximum: 90, description: "Look-back window in days, default 30" } } },
        }
      : t,
  );
}

export class ApiToolProvider implements ToolProvider {
  private readonly teamIds: string[];
  private readonly names = new Map<string, string>();

  /**
   * @param teams the selected team(s); fixed by the server from the session, never by the LLM.
   * Empty = "Alle Teams": only system-wide tools, no per-person data.
   */
  constructor(teams: Team[]) {
    this.teamIds = teams.map((t) => {
      const id = tidiTeamId(t);
      this.names.set(id, TEAM_LABEL[t]);
      return id;
    });
  }

  private teamName(teamId: string): string {
    return this.names.get(teamId) ?? teamId;
  }

  async listTools() {
    return this.teamIds.length ? TOOLS : systemToolDefs();
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<string> {
    if (!this.teamIds.length && (!SYSTEM_TOOLS.has(name) || args.perMember === true)) {
      throw new Error(`${name} needs a selected team`);
    }
    const result = await this.run(name, args);
    return JSON.stringify(result);
  }

  async close() {}

  private async run(name: string, args: Record<string, unknown>): Promise<unknown> {
    switch (name) {
      case "get_team_load":
        return this.perTeam((id) => this.teamLoad(id));
      case "get_team_performance": {
        const granularity = args.granularity === "day" ? "day" : "week";
        const count = int(args.count, 1, 12, 4);
        return this.perTeam((id) => this.performance(id, granularity, count));
      }
      case "get_team_stats": {
        const days = int(args.days, 1, 90, 30);
        return this.perTeam((id) => this.stats(id, days));
      }
      case "get_ai_answers": {
        const days = int(args.days, 1, 90, 30);
        return args.perMember === true
          ? this.perTeam((id) => this.aiAnswersPerMember(id, days))
          : this.aiAnswersTotal(days);
      }
      case "get_ticket_flow":
        return this.ticketFlow(["24h", "7d", "30d"].includes(String(args.range)) ? String(args.range) : "7d");
      case "get_queue_overview":
        return this.queues();
      case "get_dashboard":
        return this.dashboard();
      case "get_waiting_tickets": {
        const minHours = int(args.minHours, 1, 720, 4);
        const limit = int(args.limit, 1, 50, 15);
        return this.perTeam((id) => this.waitingTickets(id, minHours, limit));
      }
      case "get_forecast": {
        const metric = args.metric === "reopened" || args.metric === "incoming" ? args.metric : "closed";
        return this.forecast(metric, int(args.weeks, 1, 8, 4));
      }
      default:
        throw new Error(`Unknown tool ${name}`);
    }
  }

  /** Runs a team-scoped lookup for the selected team, or for each selected team side by side. */
  private async perTeam<T>(fn: (teamId: string) => Promise<T>): Promise<T | { teams: T[] }> {
    const results = await Promise.all(this.teamIds.map(fn));
    return results.length === 1 ? results[0] : { teams: results };
  }

  private async teamLoad(teamId: string) {
    // layout=list requires limit=50; the Tickets in `page` are dropped – only counts leave this function
    const o = await tidiGet<Overview>(`/ticket-overview/teams/${teamId}`, { layout: "list", limit: 50, offset: 0, statusView: "active" });
    return {
      team: o.team.name,
      ticketsByStatus: o.statusCounts,
      members: o.members.map((m) => ({
        name: m.displayName,
        availability: m.availability,
        openTickets: m.openTicketCount,
        maxActiveTickets: m.maxActiveTickets,
        waitingTickets: m.waitingTicketCount,
      })),
    };
  }

  private async performance(teamId: string, granularity: "day" | "week", requested: number) {
    // Daily data always reaches back to the last workday – the model asked for count=1
    // (= only today, incomplete) when the user meant "letzter Arbeitstag"
    const lastWorkday = berlinDay(rangeWindows().day.from);
    const daysBack = Math.round((Date.parse(berlinDay(new Date())) - Date.parse(lastWorkday)) / 86_400_000);
    const count = granularity === "day" ? Math.max(requested, daysBack + 1) : requested;
    const p = await tidiGet<Perf>("/performance", { teamId, granularity, count, tz: TZ });
    const members = p.members.map((m) => {
      const closed = sum(m.closed);
      const reopened = sum(m.reopened);
      return {
        name: m.user.displayName,
        total: { answered: sum(m.answered), closed, reopened, moved: sum(m.moved), reopenRatePct: pct(reopened, closed) },
        perBucket: { answered: m.answered, closed: m.closed, reopened: m.reopened, moved: m.moved },
        now: m.now,
      };
    });
    const closedAll = sum(p.totals.closed);
    return {
      team: this.teamName(teamId),
      granularity,
      // Week labels are computed here – the model must not work out calendar weeks itself
      buckets: p.buckets.map((b, i) =>
        granularity === "week"
          ? weekLabel(b) + (i === p.buckets.length - 1 ? " – laufende Woche, unvollständig" : "")
          : date(b) +
            (berlinDay(new Date(b)) === berlinDay(new Date())
              ? " (heute, läuft noch)"
              : berlinDay(new Date(b)) === lastWorkday
                ? " (letzter Werktag)"
                : ""),
      ),
      teamTotal: {
        answered: sum(p.totals.answered),
        closed: closedAll,
        reopened: sum(p.totals.reopened),
        moved: sum(p.totals.moved),
        reopenRatePct: pct(sum(p.totals.reopened), closedAll),
      },
      // The team's own numbers per bucket (same order as `buckets`) – use these for team
      // time series instead of adding up the members, which misses former members
      teamPerBucket: {
        answered: p.totals.answered,
        closed: p.totals.closed,
        reopened: p.totals.reopened,
        moved: p.totals.moved,
      },
      members: members.sort((a, b) => b.total.closed - a.total.closed),
    };
  }

  private async stats(teamId: string, days: number) {
    const s = await tidiGet<Stats>(`/teams/${teamId}/stats`, lookBack(days));
    return {
      team: this.teamName(teamId),
      period: `${date(s.from)} – ${date(s.to)}`,
      teamTotal: {
        answered: s.totals.answered,
        closed: s.totals.closed,
        onlineHours: hours(s.totals.onlineMs),
        pausedHours: hours(s.totals.pausedMs),
      },
      members: s.members.map((m) => ({
        name: m.user.displayName,
        formerMember: m.former,
        answered: m.answered,
        closed: m.closed,
        onlineHours: hours(m.onlineMs),
        pausedHours: hours(m.pausedMs),
      })),
    };
  }

  private async aiAnswersTotal(days: number) {
    const { totals } = await tidiGet<{ totals: AiTotals }>("/ai/answer-posts", { ...lookBack(days), limit: 1 });
    return { scope: "system-wide, all teams", days, ...totals };
  }

  private async aiAnswersPerMember(teamId: string, days: number) {
    const w = lookBack(days);
    const totals = async (userId: string) =>
      (await tidiGet<{ totals: AiTotals }>("/ai/answer-posts", { ...w, userId, limit: 1 })).totals;

    // Members of the selected team only – ids come from TiDi, never from the LLM
    const { members } = await tidiGet<Perf>("/performance", { teamId, granularity: "week", count: 1, tz: TZ });
    const rows = [];
    for (let i = 0; i < members.length; i += 5) {
      const chunk = members.slice(i, i + 5);
      rows.push(
        ...(await Promise.all(
          chunk.map(async (m) => {
            const t = await totals(m.user.id);
            return { name: m.user.displayName, ...t, readySharePct: pct(t.ready, t.posts) };
          }),
        )),
      );
    }
    return { team: this.teamName(teamId), days, members: rows.sort((a, b) => b.posts - a.posts) };
  }

  private async ticketFlow(range: string) {
    const f = await tidiGet<{
      bucket: string;
      buckets: string[];
      incoming: number[];
      incomingSpam: number[];
      answered: number[];
      closed: number[];
      reopened: number[];
      moved: number[];
    }>("/dashboard/ticket-flow", { range, tz: TZ });
    return {
      scope: "system-wide, all teams",
      range,
      bucket: f.bucket,
      rows: f.buckets.map((b, i) => ({
        start: f.bucket === "day" ? date(b) : b,
        incoming: f.incoming[i],
        incomingSpam: f.incomingSpam[i],
        answered: f.answered[i],
        closed: f.closed[i],
        reopened: f.reopened[i],
        moved: f.moved[i],
      })),
      total: {
        incoming: sum(f.incoming),
        answered: sum(f.answered),
        closed: sum(f.closed),
        reopened: sum(f.reopened),
        moved: sum(f.moved),
      },
    };
  }

  private async waitingTickets(teamId: string, minHours: number, limit: number) {
    const all = await teamActiveTickets(teamId);
    const now = Date.now();
    const age = (t: ActiveTicket) => ageHours(t, now);
    const matching = all.filter((t) => withoutComment(t) && age(t) > minHours).sort((a, b) => age(b) - age(a));
    const prio = priorityLabel;

    return {
      team: this.teamName(teamId),
      criterion: `active (ready or in progress), no comment, created more than ${minHours} h ago – approximation, not a measured first-response time`,
      activeTickets: all.length,
      matching: matching.length,
      unassigned: matching.filter((t) => !t.assigneeId).length,
      vip: matching.filter((t) => t.customerStatus?.isVip).length,
      slaPlus: matching.filter((t) => t.customerStatus?.hasSlaPlus).length,
      olderThan24h: matching.filter((t) => age(t) > 24).length,
      byQueue: countBy(matching, queueName),
      byPriority: countBy(matching, prio),
      oldest: matching.slice(0, limit).map((t) => ({
        key: t.key,
        queue: queueName(t),
        priority: prio(t),
        ageHours: Math.round(age(t)),
        jiraStatus: t.jiraStatusName ?? t.status,
        assigned: !!t.assigneeId,
        vip: !!t.customerStatus?.isVip,
        slaPlus: !!t.customerStatus?.hasSlaPlus,
      })),
    };
  }

  /**
   * Weekly history of the selection plus a server-side forecast. The running week is not
   * part of the history (it is incomplete); the forecast starts with it.
   */
  private async forecast(metric: "closed" | "reopened" | "incoming", weeks: number) {
    const scope = this.teamIds.length ? this.teamIds.map((id) => this.teamName(id)).join(" und ") : "Alle Teams";
    if (metric === "incoming" && this.teamIds.length) {
      return { scope, error: "TiDi liefert keinen Eingang pro Team. Eine Eingangsprognose gibt es nur unter 'Alle Teams'. Nutze metric=closed für das Team." };
    }

    // Weekly buckets (oldest first, the last one is the running week)
    const perfs = this.teamIds.length
      ? await Promise.all(this.teamIds.map((teamId) => tidiGet<Perf>("/performance", { teamId, granularity: "week", count: 16, tz: TZ })))
      : [await tidiGet<Perf>("/performance", { granularity: "week", count: 16, tz: TZ })];
    const buckets = perfs[0].buckets;

    let values: (number | null)[];
    if (metric === "incoming") {
      // Incoming exists only system-wide and for the last 30 days: complete weeks only
      const flow = await tidiGet<{ buckets: string[]; incoming: number[] }>("/dashboard/ticket-flow", { range: "30d", tz: TZ });
      const perDay = new Map(flow.buckets.map((b, i) => [berlinDay(new Date(b)), flow.incoming[i]]));
      values = buckets.map((b) => {
        const days = Array.from({ length: 7 }, (_, k) => berlinDay(new Date(Date.parse(b) + k * 86_400_000 + 12 * 3_600_000)));
        return days.every((d) => perDay.has(d)) ? days.reduce((a, d) => a + (perDay.get(d) ?? 0), 0) : null;
      });
    } else {
      values = buckets.map((_, i) =>
        perfs.every((p) => p.totals[metric][i] == null) ? null : perfs.reduce((a, p) => a + (p.totals[metric][i] ?? 0), 0),
      );
    }

    // History = complete weeks with data; the running (last) week is excluded
    const complete = values.slice(0, -1);
    const firstKnown = complete.findIndex((v) => v != null);
    const known = firstKnown < 0 ? [] : complete.slice(firstKnown);
    const lastKnown = known.length - 1 - [...known].reverse().findIndex((v) => v != null);
    const series = usableHistory(known.slice(0, lastKnown + 1));
    const histStart = buckets.length - 1 - series.length;
    const f = forecast(series, weeks);

    // Labels for the future weeks; noon avoids landing on Sunday around DST changes
    const running = Date.parse(buckets[buckets.length - 1]);
    const futureLabel = (k: number) => weekLabel(new Date(running + k * 7 * 86_400_000 + 12 * 3_600_000).toISOString());
    const metricLabel = { closed: "Geschlossen", reopened: "Wiedereröffnet", incoming: "Eingang" }[metric];

    return {
      scope,
      metric: metricLabel,
      method: FORECAST_METHOD,
      certainty:
        f.points < 5
          ? `Nur ${f.points} abgeschlossene Wochen als Grundlage – die Prognose ist entsprechend unsicher, das sagen.`
          : `${f.points} abgeschlossene Wochen als Grundlage.`,
      trendPerWeek: f.trendPerWeek,
      history: series.map((v, i) => ({ week: weekLabel(buckets[histStart + i]), value: v })),
      runningWeekSoFar: { week: weekLabel(buckets[buckets.length - 1]), value: values[values.length - 1], note: "laufende Woche, noch unvollständig" },
      forecast: f.mid.map((m, k) => ({ week: futureLabel(k) + (k === 0 ? " (laufend)" : ""), expected: m, low: f.low[k], high: f.high[k] })),
      chart: "Das Cockpit zeichnet das Prognose-Diagramm selbst aus diesen Daten – kein eigenes chart dafür erstellen.",
    };
  }

  private async dashboard() {
    // `capacity` (per-person rows) is left out on purpose
    const d = await tidiGet<{
      activeTickets: number;
      waitingTickets: number;
      unmappedTickets: number;
      teams: number;
      users: number;
      queues: number;
      availability?: { online: number; paused: number; offline: number };
    }>("/dashboard");
    return {
      scope: "system-wide, all teams",
      activeTickets: d.activeTickets,
      waitingTickets: d.waitingTickets,
      unmappedTickets: d.unmappedTickets,
      teams: d.teams,
      users: d.users,
      queues: d.queues,
      availability: d.availability,
    };
  }

  private async queues() {
    const { items } = await tidiGet<{ items: { queue: { name: string } | null; ticketCount: number; statusCounts?: Record<string, number> }[] }>(
      "/ticket-overview/queues",
    );
    return {
      scope: "system-wide, all teams",
      queues: items
        .filter((q) => q.ticketCount > 0)
        .map((q) => ({ queue: q.queue?.name ?? "(keine Queue)", tickets: q.ticketCount, byStatus: q.statusCounts }))
        .sort((a, b) => b.tickets - a.tickets),
    };
  }
}
