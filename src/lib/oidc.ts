import * as client from "openid-client";
import { getConfig } from "./config";
import type { Role } from "./roles";
import type { Membership } from "./session";
import { TEAMS, type Team } from "./teams";

let discovered: Promise<client.Configuration> | undefined;

/** OIDC discovery against ADFS or Entra ID, cached for the process lifetime. */
export function oidcConfig(): Promise<client.Configuration> {
  if (!discovered) {
    const cfg = getConfig();
    discovered = client
      .discovery(new URL(cfg.OIDC_ISSUER!), cfg.OIDC_CLIENT_ID!, cfg.OIDC_CLIENT_SECRET)
      .catch((err) => {
        discovered = undefined; // retry on next request
        throw err;
      });
  }
  return discovered;
}

export function redirectUri(): string {
  return new URL("/api/auth/callback", getConfig().APP_URL).toString();
}

/** ADFS sends a single group as a string and several as an array. */
function claimList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string");
  if (typeof value === "string") return [value];
  return [];
}

/** Maps the user's AD groups to the cockpit teams they may see. Empty = no access. */
export function teamsFromClaims(claims: Record<string, unknown>): Team[] {
  const cfg = getConfig();
  const groups = new Set(claimList(claims[cfg.OIDC_GROUPS_CLAIM]).map((g) => g.toLowerCase()));
  const has = (g?: string) => !!g && groups.has(g.toLowerCase());

  if (has(cfg.AUTH_GROUP_ALL)) return [...TEAMS];
  const teams: Team[] = [];
  if (has(cfg.AUTH_GROUP_BASIC)) teams.push("basic");
  if (has(cfg.AUTH_GROUP_TECHNICAL)) teams.push("technical");
  return teams;
}

/**
 * Global role derived from AD group membership: an optional admin group wins,
 * otherwise the user is a normal employee (their team roles live in the
 * memberships, see membershipsFromClaims).
 */
export function roleFromClaims(claims: Record<string, unknown>): Role {
  const cfg = getConfig();
  const groups = new Set(claimList(claims[cfg.OIDC_GROUPS_CLAIM]).map((g) => g.toLowerCase()));
  const has = (g?: string) => !!g && groups.has(g.toLowerCase());
  if (has(cfg.AUTH_GROUP_ADMIN)) return "admin";
  return "employee";
}

/**
 * Team memberships with their per-team role, derived from AD groups.
 * The "all" group grants head_of for both cockpit teams; the team groups
 * grant teamlead for the respective team. The admin group grants no membership –
 * admins need no team.
 */
export function membershipsFromClaims(claims: Record<string, unknown>): Membership[] {
  const cfg = getConfig();
  const groups = new Set(claimList(claims[cfg.OIDC_GROUPS_CLAIM]).map((g) => g.toLowerCase()));
  const has = (g?: string) => !!g && groups.has(g.toLowerCase());
  const list: Membership[] = [];
  if (has(cfg.AUTH_GROUP_ALL)) {
    for (const team of TEAMS) list.push({ team, role: "head_of" });
  } else {
    if (has(cfg.AUTH_GROUP_BASIC)) list.push({ team: "basic", role: "teamlead" });
    if (has(cfg.AUTH_GROUP_TECHNICAL)) list.push({ team: "technical", role: "teamlead" });
  }
  return list;
}

export function displayName(claims: Record<string, unknown>): string {
  for (const k of ["name", "given_name", "unique_name", "upn", "email", "sub"]) {
    const v = claims[k];
    if (typeof v === "string" && v.trim()) return v.replace(/^.*\\/, ""); // strip DOMAIN\ prefix
  }
  return "Unbekannt";
}
