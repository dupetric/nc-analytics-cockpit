import { SignJWT, jwtVerify, type JWTPayload } from "jose";
import { getConfig } from "./config";
import { isRole, type Role } from "./roles";
import { isTeam, TEAMS, type Team } from "./teams";

export const SESSION_COOKIE = "cockpit_session";
export const LOGIN_COOKIE = "cockpit_login";
export const SESSION_HOURS = 8;

/** A team membership with its role (per-team roles, Issue #2). */
export type Membership = { team: string; role: Role };

export type User = {
  sub: string;
  name: string;
  email?: string;
  /** Global role. `admin` needs no team membership and sees the whole system. */
  role: Role;
  /** Role per team membership. Empty for admins. */
  memberships: Membership[];
  /** Cockpit teams the user belongs to (admin: all cockpit teams). */
  teams: Team[];
  /**
   * `true` for local-login sessions that are backed by the `users` table.
   * gettUser() then reloads role/teams/memberships from the DB on every request,
   * so role/team/active changes and deactivation take effect immediately.
   */
  db?: boolean;
};

function key(): Uint8Array {
  return new TextEncoder().encode(getConfig().SESSION_SECRET);
}

async function sign(payload: JWTPayload, audience: string, expiresIn: string): Promise<string> {
  return new SignJWT(payload)
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setAudience(audience)
    .setExpirationTime(expiresIn)
    .sign(key());
}

async function verify(token: string | undefined, audience: string): Promise<JWTPayload | null> {
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, key(), { algorithms: ["HS256"], audience });
    return payload;
  } catch {
    return null;
  }
}

export function createSessionToken(user: User): Promise<string> {
  return sign({ ...user }, "session", `${SESSION_HOURS}h`);
}

function unique<T>(items: T[]): T[] {
  return [...new Set(items)];
}

export async function readSessionToken(token: string | undefined): Promise<User | null> {
  const p = await verify(token, "session");
  if (!p || typeof p.sub !== "string" || typeof p.name !== "string" || !Array.isArray(p.teams)) return null;
  const role = isRole(p.role) ? p.role : "employee";
  const teams = unique((p.teams as unknown[]).filter(isTeam));
  const memberships = (Array.isArray(p.memberships) ? p.memberships : []).flatMap((m) => {
    const r = m as Partial<Membership>;
    return typeof r?.team === "string" && r.team && isRole(r.role) ? [{ team: r.team, role: r.role }] : [];
  });
  // Everyone except admin must belong to at least one (cockpit) team.
  if (role !== "admin" && teams.length === 0) return null;
  return {
    sub: p.sub,
    name: p.name,
    email: typeof p.email === "string" ? p.email : undefined,
    teams: teams.length ? teams : [...TEAMS],
    role,
    memberships,
    db: p.db === true,
  };
}

/** Short-lived state for the OIDC round trip (state, nonce, PKCE verifier). */
export type LoginState = { state: string; nonce: string; verifier: string; returnTo: string };

export function createLoginToken(s: LoginState): Promise<string> {
  return sign({ ...s }, "login", "10m");
}

export async function readLoginToken(token: string | undefined): Promise<LoginState | null> {
  const p = await verify(token, "login");
  if (!p) return null;
  const { state, nonce, verifier, returnTo } = p as Record<string, unknown>;
  if (typeof state !== "string" || typeof nonce !== "string" || typeof verifier !== "string") return null;
  return { state, nonce, verifier, returnTo: safeReturnTo(returnTo) };
}

/** Only allow same-origin relative paths as post-login targets. */
export function safeReturnTo(value: unknown): string {
  return typeof value === "string" && value.startsWith("/") && !value.startsWith("//") ? value : "/";
}

export function cookieOptions(maxAgeSeconds: number) {
  return {
    httpOnly: true,
    secure: getConfig().APP_URL.startsWith("https://"),
    sameSite: "lax" as const,
    path: "/",
    maxAge: maxAgeSeconds,
  };
}
