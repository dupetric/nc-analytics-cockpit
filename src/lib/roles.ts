import { TEAMS, type Team } from "./teams";

/** The four roles of the cockpit (see the Jira epic "Rollen"). */
export const ROLES = ["employee", "teamlead", "head_of_cs", "admin"] as const;
export type Role = (typeof ROLES)[number];

export const ROLE_LABEL: Record<Role, string> = {
  employee: "Mitarbeiter*in",
  teamlead: "Teamlead",
  head_of_cs: "Head of Support",
  admin: "Admin",
};

export function isRole(value: unknown): value is Role {
  return typeof value === "string" && (ROLES as readonly string[]).includes(value);
}

/**
 * Per-person data ("Teamstatistik" per member) is only for leads and up.
 * Employees see aggregated numbers only (see the epic, Phase 3: "Meine Leistung").
 */
export function canSeePerPerson(role: Role): boolean {
  return role === "teamlead" || role === "head_of_cs" || role === "admin";
}

/**
 * head_of_cs and admin lead all cockpit teams.
 * When their team list is empty they get both teams; others keep their explicit list.
 */
export function effectiveTeams(role: Role, teams: readonly Team[]): Team[] {
  if (role === "head_of_cs" || role === "admin") {
    return teams.length ? [...teams] : [...TEAMS];
  }
  return [...teams];
}
