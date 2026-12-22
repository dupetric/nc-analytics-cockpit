import { fmt } from "../../components/format";
import { getConfig } from "../config";
import type { Range } from "../ranges";
import type { Action, Kpi } from "../report/schema";
import { scopeTeams, TEAM_LABEL, TEAMS, type Scope, type Team } from "../teams";
import { backlogAction, capacityAction, sortActions, trendActions, waitingActions } from "./actions";
import { fetchTeamAiAnswers, rangeWindows, type AiAnswerStats, type RangeWindows } from "./ai-answers";
import { tidiGet, tidiTeamId } from "./api";
import { allActiveTickets, teamActiveTickets, type ActiveTicket } from "./tickets";
import { queuePressure, type QueuePressure } from "./queue-pressure";

/** Tickets per calendar week (oldest first); the last week is the running one. */
export type WeeklyFlow = {
  weeks: string[]; // "KW 46"
  spans: string[]; // "09.11.–15.11."
  /** Monday of each week, Berlin calendar day "YYYY-MM-DD" */
  starts: string[];
  closed: (number | null)[];
  reopened: (number | null)[];
  /**
   * New Tickets per week, only for "Alle Teams" (TiDi has no incoming per team) and only
   * for weeks fully inside TiDi's 30-day ticket flow; null elsewhere.
   */
  incoming: (number | null)[];
};

/** One person in the team statistics; numbers for the selected range, load "now". */
export type MemberRow = {
  name: string;
  team?: string;
  availability: string;
  open: number;
  capacityUsed?: number;
  maxActive: number;
  waiting: number;
  answered: number;
  closed: number;
  reopenRatePct: number | null;
};

/** One TiDi team in the "Alle Teams" statistics (no per-person data). */
export type TeamRow = { name: string; members: number; answered: number; closed: number };

export type TeamStats =
  | { kind: "members"; rows: Record<Range, MemberRow[]> }
  | { kind: "teams"; rows: Record<Range, TeamRow[]> };

/** Live data of one team, both teams or all of TiDi. */
export type Situation = {
  queuePressure: QueuePressure[];
  kpis: Record<Range, Kpi[]>;
  ai: AiAnswerStats;
  weekly: WeeklyFlow;
  teamStats: TeamStats;
  /** "Handlungsbedarf", most urgent first */
  actions: Action[];
  fetchedAt: string;
};

type Overview = {
  members: {
    id: string;
    displayName: string;
    availability: string;
    capacityTicketCount?: number;
    openTicketCount: number;
    maxActiveTickets: number;
    waitingTicketCount: number;
  }[];
  statusCounts: Record<string, number>;
};
type StatsEntry = { answered: number | null; closed: number | null; onlineMs: number | null };
type Stats = { totals: StatsEntry; members: (StatsEntry & { user: { id: string }; former: boolean })[] };
type Series = { answered: (number | null)[]; closed: (number | null)[]; reopened: (number | null)[] };
type Perf = { buckets: string[]; members: ({ user: { id: string; displayName: string } } & Series)[]; totals: Series };
type TeamData = { team: Team; overview: Overview; daily: Perf; weekly: Perf; stats: Stats[]; tickets: ActiveTicket[] };

const TZ = "Europe/Berlin";
const WEEKS = 26;
const CACHE_MS = 3 * 60_000;
const cache = new Map<Scope, { at: number; value: Situation }>();

const sum = (xs: (number | null | undefined)[]) => xs.reduce<number>((a, x) => a + (x ?? 0), 0);
const rate = (part: number, whole: number) => (whole ? Math.round((part / whole) * 1000) / 10 : null);

/** Calendar day (Berlin) of an instant, e.g. "2026-11-10" */
export function berlinDay(d: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

/** ISO calendar week of a Berlin calendar day "YYYY-MM-DD" */
function isoWeek(day: string): number {
  const [y, m, d] = day.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  t.setUTCDate(t.getUTCDate() + 4 - (t.getUTCDay() || 7));
  return Math.ceil(((t.getTime() - Date.UTC(t.getUTCFullYear(), 0, 1)) / 86_400_000 + 1) / 7);
}

const short = (day: string) => `${day.slice(8, 10)}.${day.slice(5, 7)}.`;

/** Label of a weekly TiDi bucket (its start instant), e.g. "KW 39 (ab 21.09.)" */
export function weekLabel(bucketStart: string): string {
  const day = berlinDay(new Date(bucketStart));
  return `KW ${isoWeek(day)} (ab ${short(day)})`;
}

export function liveDataConfigured(): boolean {
  const cfg = getConfig();
  return !!(cfg.TIDI_API_URL && cfg.TIDI_TOKEN && cfg.TIDI_TEAM_ID_BASIC && cfg.TIDI_TEAM_ID_TECHNICAL);
}

/** Weekly buckets → labelled flow, starting at the first week with data. */
function toWeekly(buckets: string[], series: Series): WeeklyFlow {
  const first = buckets.findIndex((_, i) => series.answered[i] != null || series.closed[i] != null || series.reopened[i] != null);
  const idx = first < 0 ? [] : buckets.map((_, i) => i).slice(first);
  const days = idx.map((i) => berlinDay(new Date(buckets[i])));
  return {
    weeks: days.map((d) => `KW ${isoWeek(d)}`),
    spans: days.map((d) => `${short(d)}–${short(addDays(d, 6))}`),
    starts: days,
    closed: idx.map((i) => series.closed[i]),
    reopened: idx.map((i) => series.reopened[i]),
    incoming: idx.map(() => null),
  };
}

/** "YYYY-MM-DD" plus n days */
function addDays(day: string, n: number): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/**
 * Incoming per week from TiDi's daily ticket flow (last 30 days). A week counts only when
 * all its days are covered – or it is the running week, which is partial anyway.
 */
function weeklyIncoming(weekly: WeeklyFlow, flow: { buckets: string[]; incoming: number[] }): (number | null)[] {
  const perDay = new Map(flow.buckets.map((b, i) => [berlinDay(new Date(b)), flow.incoming[i]]));
  const today = berlinDay(new Date());
  return weekly.starts.map((start, w) => {
    const days = Array.from({ length: 7 }, (_, k) => addDays(start, k)).filter((d) => d <= today);
    const running = w === weekly.starts.length - 1;
    if (!days.length || (!running && days.length !== 7) || days.some((d) => perDay.get(d) == null)) return null;
    return days.reduce((a, d) => a + perDay.get(d)!, 0);
  });
}

/** Element-wise sum of the same series from several teams (null where all are null). */
function addSeries(list: Series[]): Series {
  const add = (key: keyof Series) =>
    list[0][key].map((_, i) => (list.every((s) => s[key][i] == null) ? null : sum(list.map((s) => s[key][i]))));
  return { answered: add("answered"), closed: add("closed"), reopened: add("reopened") };
}

/** Indexes of the daily buckets that belong to a range */
function dayIndexes(buckets: string[], r: Range, windows: RangeWindows): number[] {
  if (r === "day") {
    const i = buckets.findIndex((b) => berlinDay(new Date(b)) === berlinDay(windows.day.from));
    return i < 0 ? [] : [i];
  }
  return buckets.map((_, i) => i).slice(r === "7d" ? -7 : -30);
}

/**
 * Fetches the live data (cached 3 minutes per scope). Throws when TiDi fails.
 * For "both" the team numbers are added up: Basic and Technical serve almost
 * disjoint Tickets (checked: 1 of about 1,000 open Tickets is in both).
 */
export async function getSituation(scope: Scope): Promise<Situation> {
  const hit = cache.get(scope);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;

  const value = scope === "all" ? await systemSituation() : await teamSituation(scopeTeams(scope));
  cache.set(scope, { at: Date.now(), value });
  return value;
}

async function fetchTeam(team: Team, windows: RangeWindows, ranges: Range[]): Promise<TeamData> {
  const teamId = tidiTeamId(team);
  // One Promise.all for everything, so a failure never leaves a rejected promise unhandled
  const [tickets, [overview, daily, weekly, ...stats]] = await Promise.all([
    teamActiveTickets(teamId),
    Promise.all([
      // layout=list requires limit=50; only counts and members are used, the Tickets are dropped
      tidiGet<Overview>(`/ticket-overview/teams/${teamId}`, { layout: "list", limit: 50, offset: 0, statusView: "active" }),
      // 31 daily buckets up to today cover all three ranges
      tidiGet<Perf>("/performance", { teamId, granularity: "day", count: 31, tz: TZ }),
      tidiGet<Perf>("/performance", { teamId, granularity: "week", count: WEEKS, tz: TZ }),
      ...ranges.map((r) =>
        tidiGet<Stats>(`/teams/${teamId}/stats`, { from: windows[r].from.toISOString(), to: windows[r].to.toISOString() }),
      ),
    ]),
  ]);
  return { team, overview, daily, weekly, stats, tickets };
}

async function teamSituation(teams: Team[]): Promise<Situation> {
  const windows = rangeWindows();
  const ranges = Object.keys(windows) as Range[];
  const data = await Promise.all(teams.map((t) => fetchTeam(t, windows, ranges)));

  const members = data.flatMap((d) => d.overview.members);
  const ai = await fetchTeamAiAnswers(
    data.flatMap((d) => d.daily.members.map((m) => m.user.id)),
    windows,
  );

  // Right now: Ticket counts by status (TiDi: active = ready + in progress)
  const status = (key: string) => sum(data.map((d) => d.overview.statusCounts[key]));
  const active = status("ready") + status("in_progress");
  const waiting = status("waiting");

  // Load: Tickets counting toward capacity vs. the members' maximum
  const capacityUsed = sum(members.map((m) => m.capacityTicketCount ?? m.openTicketCount));
  const capacityMax = sum(members.map((m) => m.maxActiveTickets));
  const load = capacityMax ? Math.round((capacityUsed / capacityMax) * 100) : null;
  const online = members.filter((m) => m.availability === "online").length;

  const kpis = Object.fromEntries(
    ranges.map((r, k) => {
      const answered = sum(data.map((d) => d.stats[k].totals.answered));
      const closed = sum(data.map((d) => d.stats[k].totals.closed));
      const cr = data.map((d) => {
        const idx = dayIndexes(d.daily.buckets, r, windows);
        return { closed: sum(idx.map((i) => d.daily.totals.closed[i])), reopened: sum(idx.map((i) => d.daily.totals.reopened[i])) };
      });
      const reopenRate = rate(sum(cr.map((x) => x.reopened)), sum(cr.map((x) => x.closed)));

      const list: Kpi[] = [
        { label: "Aktive Tickets (jetzt)", value: active, hint: { post: "bereit oder in Bearbeitung" }, status: "neutral" },
        { label: "Wartende Tickets (jetzt)", value: waiting, hint: { post: "warten auf Rückmeldung" }, status: "neutral" },
      ];
      // Unknown totals (including an unconfigured capacity) are not measured zeroes.
      if (data.every(d => d.stats[k].totals.answered != null)) {
        list.push({ label: "Beantwortet", value: answered, hint: { post: "im gewählten Zeitraum" }, status: "neutral" });
      }
      if (data.every(d => d.stats[k].totals.closed != null)) {
        list.push({
          label: "Geschlossen",
          value: closed,
          hint: reopenRate == null ? undefined : { pre: "Reopen-Quote", bold: `${fmt(reopenRate)} %` },
          status: "neutral",
        });
      }
      if (load !== null) {
        list.push({
          label: "Auslastung (jetzt)",
          value: load,
          suffix: "%",
          hint: { bold: `${online} von ${members.length}`, post: "online" },
          // 100 % = every member at their configured maximum of active Tickets
          status: load >= 100 ? "bad" : load >= 85 ? "warn" : "ok",
        });
      }
      return [r, list];
    }),
  ) as Record<Range, Kpi[]>;

  // Team statistics: current members only, one row per person
  const showTeam = teams.length > 1;
  const rows = Object.fromEntries(
    ranges.map((r, k) => {
      const list: MemberRow[] = data.flatMap((d) => {
        const idx = dayIndexes(d.daily.buckets, r, windows);
        const stats = new Map(d.stats[k].members.map((m) => [m.user.id, m]));
        const daily = new Map(d.daily.members.map((m) => [m.user.id, m]));
        return d.overview.members.map((m) => {
          const s = stats.get(m.id);
          const p = daily.get(m.id);
          const closedDaily = p ? sum(idx.map((i) => p.closed[i])) : 0;
          return {
            name: m.displayName,
            team: showTeam ? TEAM_LABEL[d.team].replace("Team ", "") : undefined,
            availability: m.availability,
            open: m.openTicketCount,
            capacityUsed: m.capacityTicketCount ?? m.openTicketCount,
            maxActive: m.maxActiveTickets,
            waiting: m.waitingTicketCount,
            answered: s?.answered ?? 0,
            closed: s?.closed ?? 0,
            reopenRatePct: p ? rate(sum(idx.map((i) => p.reopened[i])), closedDaily) : null,
          };
        });
      });
      return [r, list.sort((a, b) => b.closed - a.closed)];
    }),
  ) as Record<Range, MemberRow[]>;

  const weekly = toWeekly(data[0].weekly.buckets, addSeries(data.map((d) => d.weekly.totals)));
  const tickets = data.flatMap((d) => d.tickets);
  const overMax = members.filter((m) => m.maxActiveTickets > 0 && (m.capacityTicketCount ?? m.openTicketCount) > m.maxActiveTickets).length;

  const fetchedAt = new Date().toISOString();
  return {
    kpis,
    ai: { totals: ai, fetchedAt },
    queuePressure: queuePressure(tickets, Date.parse(fetchedAt)),
    weekly,
    teamStats: { kind: "members", rows },
    actions: sortActions([...waitingActions(tickets), capacityAction(overMax), ...trendActions(weekly)]),
    fetchedAt,
  };
}

type Dashboard = {
  activeTickets: number;
  waitingTickets: number;
  users: number;
  availability?: { online: number; paused: number; offline: number };
  /** Only users at or over capacity */
  capacity?: { openTicketCount: number; capacityTicketCount?: number; maxActiveTickets: number }[];
};
type Flow = { buckets: string[]; incoming: number[]; incomingSpam: number[]; answered: number[]; closed: number[]; reopened: number[] };
type TidiTeam = { id: string; name: string; memberCount: number };

/**
 * All of TiDi, the same numbers as TiDi's own dashboard. No load KPI: `/dashboard`
 * only lists users at or over capacity, not everyone. The team statistics compare
 * the TiDi teams; their numbers are per team and not added up (members can overlap).
 */
async function systemSituation(): Promise<Situation> {
  const windows = rangeWindows();
  const ranges = Object.keys(windows) as Range[];
  // One Promise.all for everything, so a failure never leaves a rejected promise unhandled
  const [tickets, [dash, flow, weekly, { items: tidiTeams }, ...ai]] = await Promise.all([
    allActiveTickets(),
    Promise.all([
      tidiGet<Dashboard>("/dashboard"),
      // 30 daily buckets up to today cover all three ranges
      tidiGet<Flow>("/dashboard/ticket-flow", { range: "30d", tz: TZ }),
      tidiGet<Perf>("/performance", { granularity: "week", count: WEEKS, tz: TZ }),
      tidiGet<{ items: TidiTeam[] }>("/teams"),
      ...ranges.map((r) =>
        tidiGet<{ totals: AiAnswerStats["totals"]["day"] }>("/ai/answer-posts", {
          from: windows[r].from.toISOString(),
          to: windows[r].to.toISOString(),
          limit: 1,
        }).then((x) => x.totals),
      ),
    ]),
  ]);
  const teamStats = await Promise.all(
    tidiTeams.map((t) =>
      Promise.all(
        ranges.map((r) =>
          tidiGet<Stats>(`/teams/${t.id}/stats`, { from: windows[r].from.toISOString(), to: windows[r].to.toISOString() }),
        ),
      ),
    ),
  );

  const kpis = Object.fromEntries(
    ranges.map((r) => {
      const idx = dayIndexes(flow.buckets, r, windows);
      const total = (k: keyof Omit<Flow, "buckets">) => sum(idx.map((i) => flow[k][i]));
      const closed = total("closed");
      const reopenRate = rate(total("reopened"), closed);
      const list: Kpi[] = [
        { label: "Aktive Tickets (jetzt)", value: dash.activeTickets, hint: { post: "bereit oder in Bearbeitung" }, status: "neutral" },
        { label: "Wartende Tickets (jetzt)", value: dash.waitingTickets, hint: { post: "warten auf Rückmeldung" }, status: "neutral" },
        { label: "Eingang", value: total("incoming"), hint: { pre: "Spam:", bold: fmt(total("incomingSpam")) }, status: "neutral" },
        { label: "Beantwortet", value: total("answered"), hint: { post: "im gewählten Zeitraum" }, status: "neutral" },
        {
          label: "Geschlossen",
          value: closed,
          hint: reopenRate == null ? undefined : { pre: "Reopen-Quote", bold: `${fmt(reopenRate)} %` },
          status: "neutral",
        },
      ];
      return [r, list];
    }),
  ) as Record<Range, Kpi[]>;

  const rows = Object.fromEntries(
    ranges.map((r, k) => [
      r,
      tidiTeams
        .map((t, j) => ({
          name: t.name,
          members: t.memberCount,
          answered: teamStats[j][k].totals.answered ?? 0,
          closed: teamStats[j][k].totals.closed ?? 0,
        }))
        .sort((a, b) => b.closed - a.closed),
    ]),
  ) as Record<Range, TeamRow[]>;

  const base = toWeekly(weekly.buckets, weekly.totals);
  const weeklyFlow: WeeklyFlow = { ...base, incoming: weeklyIncoming(base, flow) };
  const last7 = dayIndexes(flow.buckets, "7d", windows);
  const overMax = (dash.capacity ?? []).filter(
    (c) => c.maxActiveTickets > 0 && (c.capacityTicketCount ?? c.openTicketCount) > c.maxActiveTickets,
  ).length;

  const fetchedAt = new Date().toISOString();
  return {
    kpis,
    ai: { totals: Object.fromEntries(ranges.map((r, k) => [r, ai[k]])) as AiAnswerStats["totals"], fetchedAt },
    weekly: weeklyFlow,
    queuePressure: queuePressure(tickets, Date.parse(fetchedAt)),
    teamStats: { kind: "teams", rows },
    // No names here – "Alle Teams" holds no per-person data
    actions: sortActions([
      ...waitingActions(tickets),
      capacityAction(overMax),
      backlogAction(sum(last7.map((i) => flow.incoming[i])), sum(last7.map((i) => flow.closed[i]))),
      ...trendActions(weeklyFlow),
    ]),
    fetchedAt,
  };
}

/** The team the person leads in TiDi (matched by email), for the default selection. Cached 1 hour. */
let leadsCache: { at: number; byEmail: Map<string, Team> } | undefined;

export async function leadTeamOf(email: string | undefined): Promise<Team | null> {
  if (!email || !liveDataConfigured()) return null;
  if (!leadsCache || Date.now() - leadsCache.at > 3_600_000) {
    const byEmail = new Map<string, Team>();
    for (const team of TEAMS) {
      const t = await tidiGet<{ leaders?: { email?: string }[] }>(`/teams/${tidiTeamId(team)}`);
      for (const l of t.leaders ?? []) if (l.email && !byEmail.has(l.email.toLowerCase())) byEmail.set(l.email.toLowerCase(), team);
    }
    leadsCache = { at: Date.now(), byEmail };
  }
  return leadsCache.byEmail.get(email.toLowerCase()) ?? null;
}
