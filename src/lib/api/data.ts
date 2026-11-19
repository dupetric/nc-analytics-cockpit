import type { User } from "../session";
import { canSeePerPersonIn } from "../roles";
import { allowedScopes, scopeTeams, type Scope, type Team } from "../teams";
import { getSituation, liveDataConfigured, type Situation, type TeamStats } from "../tidi/situation";
import { forecast, usableHistory, type Forecast } from "../tidi/forecast";
import { loadSnapshot } from "../report/store";
import type { Snapshot, Action } from "../report/schema";

/** Error with an HTTP-ish status for the API routes. */
export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export type ApiContext = { user: User; scopes: string[] };

/** Throws 403 when the user may not see the given scope (same rules as the UI). */
export function assertScopeAccess(user: User, scope: string): asserts scope is Scope {
  if (!allowedScopes(user).includes(scope as Scope)) {
    throw new ApiError(403, "Kein Zugriff auf diesen Scope.");
  }
}

/** Throws 403 when the token's scopes do not cover the requested read group. */
export function assertTokenScope(ctx: ApiContext, group: string): void {
  const set = new Set(ctx.scopes.map((s) => s.toLowerCase()));
  if (!set.has("*") && !set.has("read") && !set.has(group)) {
    throw new ApiError(403, `Dieser Token erlaubt den Bereich "${group}" nicht.`);
  }
}

/** Resolves a scope query param against the user. An explicit, not-allowed scope → 403. */
export function pickScope(ctx: ApiContext, raw: unknown): Scope {
  const requested = typeof raw === "string" ? (raw as Scope) : undefined;
  if (requested) {
    if (!allowedScopes(ctx.user).includes(requested)) {
      throw new ApiError(403, "Kein Zugriff auf diesen Scope.");
    }
    return requested;
  }
  return (allowedScopes(ctx.user)[0] ?? "basic") as Scope;
}

/** Removes per-person data unless the user may see it in this scope. */
function sanitizeTeamStats(teamStats: TeamStats, user: User, scope: Scope): TeamStats {
  if (teamStats.kind === "teams") return teamStats; // "Alle Teams": no per-person data
  if (canSeePerPersonIn(user, scopeTeams(scope))) return teamStats;
  return { kind: "members", rows: { day: [], "7d": [], "30d": [] } };
}

/** Live TiDi data is only available when the API + team ids are configured (like the UI). */
function ensureLiveData(): void {
  if (!liveDataConfigured()) {
    throw new ApiError(503, "Live-Daten nicht konfiguriert (TIDI_API_URL/TIDI_TOKEN/TIDI_TEAM_ID_BASIC/TIDI_TEAM_ID_TECHNICAL).");
  }
}

export async function getSituationForUser(
  ctx: ApiContext,
  rawScope: unknown,
): Promise<Situation & { redactedPerPerson: boolean }> {
  const scope = pickScope(ctx, rawScope);
  assertScopeAccess(ctx.user, scope);
  assertTokenScope(ctx, "situation");
  ensureLiveData();
  const situation = await getSituation(scope);
  const hadMemberData = situation.teamStats.kind === "members";
  const redacted = hadMemberData && !canSeePerPersonIn(ctx.user, scopeTeams(scope));
  return {
    ...situation,
    teamStats: sanitizeTeamStats(situation.teamStats, ctx.user, scope),
    redactedPerPerson: redacted,
  };
}

export async function getActionsForUser(ctx: ApiContext, rawScope: unknown): Promise<Action[]> {
  const scope = pickScope(ctx, rawScope);
  assertScopeAccess(ctx.user, scope);
  assertTokenScope(ctx, "actions");
  ensureLiveData();
  const situation = await getSituation(scope);
  return situation.actions;
}

export async function getTeamStatsForUser(ctx: ApiContext, rawScope: unknown): Promise<TeamStats> {
  const scope = pickScope(ctx, rawScope);
  assertScopeAccess(ctx.user, scope);
  assertTokenScope(ctx, "teamstats");
  ensureLiveData();
  const situation = await getSituation(scope);
  return sanitizeTeamStats(situation.teamStats, ctx.user, scope);
}

export async function getReportForUser(ctx: ApiContext, rawTeam: unknown): Promise<{
  team: Team;
  snapshot: Snapshot | null;
}> {
  const teamRaw = typeof rawTeam === "string" ? rawTeam : "";
  const team: Team =
    teamRaw === "basic" || teamRaw === "technical"
      ? teamRaw
      : (scopeTeams(pickScope(ctx, undefined))[0] ?? "basic");
  assertScopeAccess(ctx.user, team);
  assertTokenScope(ctx, "reports");
  const snapshot = await loadSnapshot(team);
  return { team, snapshot };
}

export async function getForecastForUser(ctx: ApiContext, rawScope: unknown): Promise<{
  metric: string;
  history: { week: string; value: number }[];
  forecast: { week: string; expected: number; low: number; high: number }[];
}> {
  const scope = pickScope(ctx, rawScope);
  assertScopeAccess(ctx.user, scope);
  assertTokenScope(ctx, "forecast");
  ensureLiveData();
  const situation = await getSituation(scope);
  const weeks = situation.weekly.weeks;
  const values = situation.weekly.closed; // "Geschlossen" als Metrik, über alle Scopes vergleichbar
  const history = usableHistory(values);
  const horizon = 6;
  const fc = history.length >= 3 ? (forecast(history, horizon) as Forecast) : null;
  const last = weeks.length - history.length;
  const out = { metric: "Geschlossene Tickets", history: [] as { week: string; value: number }[], forecast: [] as { week: string; expected: number; low: number; high: number }[] };
  history.forEach((v, i) => out.history.push({ week: weeks[last + i] ?? `KW ${i + 1}`, value: Math.round(v * 10) / 10 }));
  if (fc) {
    const startWeek = weeks[weeks.length - 1] ? weeks.length : weeks.length + 1;
    for (let i = 1; i <= horizon; i++) {
      const idx = fc.mid.length > 0 ? Math.min(i - 1, fc.mid.length - 1) : i - 1;
      out.forecast.push({
        week: `${startWeek + i - 1}`,
        expected: Math.round(fc.mid[idx] * 10) / 10,
        low: Math.round(fc.low[idx] * 10) / 10,
        high: Math.round(fc.high[idx] * 10) / 10,
      });
    }
  }
  return out;
}
