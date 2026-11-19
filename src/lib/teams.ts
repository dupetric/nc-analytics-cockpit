import type { Role } from "./roles";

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
 * Scopes a user may pick. The dashboard teams remain the two seeded leaves
 * (basic, technical); the full team hierarchy lives in the `teams` table.
 * Admin sees all scopes; everyone else only scopes covered by their teams.
 */
export function allowedScopes(user: { role: Role; teams: readonly Team[] }): Scope[] {
  if (user.role === "admin") return [...SCOPES];
  return SCOPES.filter((s) => scopeTeams(s).every((t) => user.teams.includes(t)));
}
