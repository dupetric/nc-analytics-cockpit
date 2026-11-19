import bcrypt from "bcryptjs";
import { getConfig } from "./config";
import { query } from "./db/pool";
import { isRole, effectiveTeams, type Role } from "./roles";
import { isTeam, type Team } from "./teams";
import type { User } from "./session";

type DbUserRow = {
  subject: string;
  name: string;
  email: string | null;
  teams: string | null;
  role: string | null;
  password_hash: string | null;
  is_active: boolean;
};

function toUser(row: DbUserRow): User | null {
  const role: Role = isRole(row.role) ? row.role : "employee";
  const teams: Team[] = (row.teams ?? "").split(",").map((s) => s.trim()).filter(isTeam);
  const effective = effectiveTeams(role, teams);
  if (effective.length === 0) return null;
  return { sub: row.subject, name: row.name || row.subject, email: row.email ?? undefined, teams: effective, role };
}

/** Timestamp-based lockout per attempt key (in memory – the app runs as a single instance). */
const locks = new Map<string, { until: number; fails: number }>();
const MAX_FAILS = 5;
const LOCK_MS = 5 * 60 * 1000;

export function isLocked(key: string): boolean {
  const l = locks.get(key);
  if (!l) return false;
  if (Date.now() > l.until) {
    locks.delete(key);
    return false;
  }
  return true;
}

function registerFail(key: string): void {
  const l = locks.get(key) ?? { until: 0, fails: 0 };
  l.fails += 1;
  if (l.fails >= MAX_FAILS) l.until = Date.now() + LOCK_MS;
  locks.set(key, l);
}

function clearFailures(key: string): void {
  locks.delete(key);
}

/** Looks up a single user row. Returns null when the user is missing or inactive. */
export async function findUserByUsername(username: string): Promise<DbUserRow | null> {
  const lower = username.trim().toLowerCase();
  if (!lower) return null;
  const rows = await query<DbUserRow>(
    `SELECT subject, name, email, teams, role, password_hash, is_active
       FROM users WHERE lower(username) = $1 AND is_active = true LIMIT 1`,
    [lower],
  );
  return rows[0] ?? null;
}

/**
 * Verifies a username + password against the users table (bcrypt).
 * Returns the session user or null. Brute-force protection: after MAX_FAILS
 * failed attempts the key (ip|username) is locked for 5 minutes.
 */
export async function verifyLocalCredentials(
  username: string,
  password: string,
  attemptKey: string,
): Promise<User | null> {
  if (isLocked(attemptKey)) return null;
  if (!username || !password) return null;
  const row = await findUserByUsername(username);
  if (!row || !row.password_hash) {
    registerFail(attemptKey);
    return null;
  }
  const ok = await bcrypt.compare(password, row.password_hash);
  if (!ok) {
    registerFail(attemptKey);
    return null;
  }
  clearFailures(attemptKey);
  return toUser(row);
}

/** Reads hashing cost from config (default 12). */
export function hashPassword(password: string, cost: number = getConfig().LOCAL_BCRYPT_COST): Promise<string> {
  return bcrypt.hash(password, cost);
}
