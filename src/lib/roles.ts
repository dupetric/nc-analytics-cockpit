import type { User } from "./session";

/**
 * The roles of the cockpit (see the Jira epic "Rollen"). `admin` is a global
 * role: an admin needs no team membership and can see the whole system.
 * All other roles are bound to team memberships (a user can have different
 * roles in different teams).
 */
export const ROLES = ["employee", "teamlead", "head_of", "report_editor", "admin"] as const;
export type Role = (typeof ROLES)[number];

export const ROLE_LABEL: Record<Role, string> = {
  employee: "Mitarbeiter*in",
  teamlead: "Teamlead",
  head_of: "Abteilungsleitung",
  report_editor: "Berichts-Editor*in",
  admin: "Admin",
};

export function isRole(value: unknown): value is Role {
  return typeof value === "string" && (ROLES as readonly string[]).includes(value);
}

/** Roles allowed in a team membership. `admin` is global and never a membership role. */
export const TEAM_ROLES = ROLES.filter((r) => r !== "admin");

export function isTeamRole(value: unknown): value is Exclude<Role, "admin"> {
  return typeof value === "string" && (TEAM_ROLES as readonly string[]).includes(value);
}

/**
 * Roles allowed as the *global* role (`users.role`): `admin` (full system access,
 * needs no team) or `employee` (everything else lives in per-team memberships).
 */
export const GLOBAL_ROLES = ["employee", "admin"] as const;

export function isGlobalRole(value: unknown): value is "employee" | "admin" {
  return typeof value === "string" && (GLOBAL_ROLES as readonly string[]).includes(value);
}

export function isAdmin(role: Role): boolean {
  return role === "admin";
}

/** Roles that may see per-person data within their teams. */
export function canSeePerPerson(role: Role): boolean {
  return role === "teamlead" || role === "head_of" || role === "admin";
}

/** A user's role in one team: their membership role, admin always counts as admin. */
export function roleInTeam(user: Pick<User, "role" | "memberships">, team: string): Role {
  if (user.role === "admin") return "admin";
  return user.memberships.find((m) => m.team === team)?.role ?? "employee";
}

/** Whether the user may see per-person data in the given teams (admin always may). */
export function canSeePerPersonIn(user: Pick<User, "role" | "memberships">, teams: readonly string[]): boolean {
  if (user.role === "admin") return true;
  return teams.some((t) => canSeePerPerson(roleInTeam(user, t)));
}
