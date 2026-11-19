import { cookies } from "next/headers";
import { getConfig } from "./config";
import { effectiveTeams } from "./roles";
import { readSessionToken, SESSION_COOKIE, type User } from "./session";
import { isTeam, TEAMS } from "./teams";

/**
 * Returns the signed-in user, or null. Every page and API route calls this
 * itself – there is deliberately no middleware-only protection.
 */
export async function getUser(): Promise<User | null> {
  const cfg = getConfig();
  if (cfg.AUTH_MODE === "dev") {
    const teams = cfg.DEV_USER_TEAMS.filter(isTeam);
    return {
      sub: "dev-user",
      name: cfg.DEV_USER_NAME,
      teams: effectiveTeams(cfg.DEV_USER_ROLE, teams.length ? teams : [...TEAMS]),
      role: cfg.DEV_USER_ROLE,
    };
  }
  const jar = await cookies();
  return readSessionToken(jar.get(SESSION_COOKIE)?.value);
}

export function firstName(user: User): string {
  // "Petric, Dominik" (AD style) or "Dominik Petric"
  const n = user.name.includes(",") ? user.name.split(",")[1] : user.name.split(" ")[0];
  return (n ?? user.name).trim();
}
