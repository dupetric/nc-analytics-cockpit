import { cookies } from "next/headers";
import { getConfig } from "./config";
import { refreshLocalUser } from "./local-auth";
import { readSessionToken, SESSION_COOKIE, type User } from "./session";
import { isTeam, TEAMS, type Team } from "./teams";

/**
 * Returns the signed-in user, or null. Every page and API route calls this
 * itself – there is deliberately no middleware-only protection.
 */
export async function getUser(): Promise<User | null> {
  const cfg = getConfig();
  if (cfg.AUTH_MODE === "dev") {
    const teamKeys = cfg.DEV_USER_TEAMS.filter(isTeam);
    const role = cfg.DEV_USER_ROLE;
    const isDevAdmin = role === "admin";
    const teams: Team[] = teamKeys.length ? teamKeys : [...TEAMS];
    const memberships = isDevAdmin ? [] : teams.map((team) => ({ team, role }));
    return { sub: "dev-user", name: cfg.DEV_USER_NAME, teams, role, memberships };
  }
  const jar = await cookies();
  const user = await readSessionToken(jar.get(SESSION_COOKIE)?.value);
  if (!user) return null;
  // DB-backed (local login) sessions reload role/teams/memberships on every
  // request: role/team/activity changes and deactivation take effect immediately.
  if (user.db) {
    const fresh = await refreshLocalUser(user.sub);
    return fresh === undefined ? user : fresh;
  }
  return user;
}

export function firstName(user: User): string {
  // "Nachname, Vorname" (AD style) or "Vorname Nachname"
  const n = user.name.includes(",") ? user.name.split(",")[1] : user.name.split(" ")[0];
  return (n ?? user.name).trim();
}
