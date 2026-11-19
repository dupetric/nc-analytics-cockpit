import { SignJWT, jwtVerify, type JWTPayload } from "jose";
import { getConfig } from "./config";
import { isRole, type Role } from "./roles";
import { isTeam, type Team } from "./teams";

export const SESSION_COOKIE = "cockpit_session";
export const LOGIN_COOKIE = "cockpit_login";
export const SESSION_HOURS = 8;

export type User = {
  sub: string;
  name: string;
  email?: string;
  teams: Team[];
  role: Role;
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

export async function readSessionToken(token: string | undefined): Promise<User | null> {
  const p = await verify(token, "session");
  if (!p || typeof p.sub !== "string" || typeof p.name !== "string" || !Array.isArray(p.teams)) return null;
  const teams = p.teams.filter(isTeam);
  const role = isRole(p.role) ? p.role : "employee";
  if (teams.length === 0) return null;
  return {
    sub: p.sub,
    name: p.name,
    email: typeof p.email === "string" ? p.email : undefined,
    teams,
    role,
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
