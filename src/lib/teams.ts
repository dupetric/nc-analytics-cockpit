export const TEAMS = ["basic", "technical"] as const;
export type Team = (typeof TEAMS)[number];

export const TEAM_LABEL: Record<Team, string> = {
  basic: "Team Basic",
  technical: "Team Technical",
};

export function isTeam(value: unknown): value is Team {
  return typeof value === "string" && (TEAMS as readonly string[]).includes(value);
}

/**
 * What the dashboard shows: one team, both cockpit teams together, or all of TiDi
 * ("all": system-wide totals, no per-person data).
 */
export const SCOPES = ["technical", "basic", "both", "all"] as const;
export type Scope = (typeof SCOPES)[number];

export const SCOPE_LABEL: Record<Scope, string> = {
  basic: "Team Basic",
  technical: "Team Technical",
  both: "Team Basic und Team Technical",
  all: "Alle Teams",
};

/** Short label for the team switch */
export const SCOPE_TAB: Record<Scope, string> = { technical: "Technical", basic: "Basic", both: "Beide", all: "Alle Teams" };

export function isScope(value: unknown): value is Scope {
  return typeof value === "string" && (SCOPES as readonly string[]).includes(value);
}

/** The cockpit teams behind a scope; empty for "all" (system-wide, not tied to a team). */
export function scopeTeams(scope: Scope): Team[] {
  if (scope === "all") return [];
  return scope === "both" ? [...TEAMS] : [scope];
}

/**
 * Scopes a user may pick: their teams, "both" when they have both, and "all" for everyone –
 * it only holds system-wide totals without per-person data.
 */
export function allowedScopes(teams: readonly Team[]): Scope[] {
  return SCOPES.filter((s) => scopeTeams(s).every((t) => teams.includes(t)));
}
