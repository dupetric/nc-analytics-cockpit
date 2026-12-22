import type { Role } from "./roles";

/** Default seeded leaf teams for the built-in support dashboard scopes. */
export const TEAMS = ["basic", "technical"] as const;
export type Team = (typeof TEAMS)[number];

/**
 * Dynamic team key format matching PostgreSQL `teams.key` (Migration 0003).
 * Allows white-label deployments to add arbitrary teams/subteams without code changes.
 */
export const TEAM_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export type TeamKey = string;

export const TEAM_LABEL: Record<string, string> = {
  basic: "Team Basic",
  technical: "Team Technical",
};

/** True for the two seeded default support teams (`basic` | `technical`). */
export function isTeam(value: unknown): value is Team {
  return typeof value === "string" && (TEAMS as readonly string[]).includes(value);
}

/** True for any valid dynamic team key (`a-z`, `0-9`, `_`, `-`, 1–64 chars). */
export function isDynamicTeamKey(value: unknown): value is TeamKey {
  return typeof value === "string" && TEAM_KEY_RE.test(value);
}

/** Human-readable display label for both seeded and custom dynamic team keys. */
export function teamDisplayLabel(key: string): string {
  if (key in TEAM_LABEL) return TEAM_LABEL[key]!;
  return key
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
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
export function allowedScopes(user: { role: Role; teams: readonly string[] }): Scope[] {
  if (user.role === "admin") return [...SCOPES];
  return SCOPES.filter((s) => s !== "all" && scopeTeams(s).every((t) => user.teams.includes(t)));
}
