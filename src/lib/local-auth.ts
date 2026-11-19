import bcrypt from "bcryptjs";
import { getConfig } from "./config";
import { query } from "./db/pool";
import { isRole, type Role } from "./roles";
import { isTeam, TEAMS, type Team } from "./teams";
import type { Membership, User } from "./session";

type MemberRow = {
  user_id: number;
  subject: string;
  name: string;
  email: string | null;
  role: string; // globale Rolle (admin, employee, …)
  password_hash: string | null;
  is_active: boolean;
  team_key: string | null; // Mitgliedschaft: Team-Key
  team_role: string | null; // Mitgliedschaft: Rolle in diesem Team
};

/**
 * Builds the session user from the raw rows (one row per team membership).
 * Rules (Issue #2): everyone except admin belongs to >= 1 cockpit team;
 * admin needs no team and gets all cockpit teams.
 */
function toUser(rows: MemberRow[]): User | null {
  const base = rows[0];
  if (!base) return null;
  const role: Role = isRole(base.role) ? base.role : "employee";
  const memberships: Membership[] = rows.flatMap((r) => {
    if (!r.team_key || !isRole(r.team_role) || r.team_role === "admin") return [];
    return [{ team: r.team_key, role: r.team_role }];
  });
  const teams: Team[] = [...new Set(memberships.map((m) => m.team))].filter(isTeam);
  if (role !== "admin" && teams.length === 0) return null;
  return {
    sub: base.subject,
    name: base.name || base.subject,
    email: base.email ?? undefined,
    role,
    memberships,
    teams: teams.length ? teams : [...TEAMS],
    db: true,
  };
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

async function rowsBy(username: string, subject: string): Promise<MemberRow[]> {
  const lower = username.trim().toLowerCase();
  const where = lower
    ? `lower(u.username) = $1 AND u.is_active = true ORDER BY t.key`
    : `u.subject = $1 ORDER BY t.key`;
  if (!lower && !subject) return [];
  return query<MemberRow>(
    `SELECT u.id AS user_id, u.subject, u.name, u.email, u.role, u.password_hash, u.is_active,
            t.key AS team_key, ut.role AS team_role
       FROM users u
       LEFT JOIN user_teams ut ON ut.user_id = u.id
       LEFT JOIN teams  t   ON t.id = ut.team_id
      WHERE ${where}`,
    [lower || subject],
  );
}

/**
 * Reloads a local user (role, teams, memberships, active flag) from the DB.
 * Returns `null` when the user is gone or deactivated (session dead), or
 * `undefined` when the DB is unavailable (keep the token data). Used by
 * getUser() so role/team/activity changes take effect immediately.
 */
export async function refreshLocalUser(sub: string): Promise<User | null | undefined> {
  let rows: MemberRow[];
  try {
    rows = await rowsBy("", sub);
  } catch {
    return undefined;
  }
  if (rows.length === 0) return null;
  const base = rows[0];
  const role: Role = isRole(base.role) ? base.role : "employee";
  const memberships: Membership[] = rows.flatMap((r) => {
    if (!r.team_key || !isRole(r.team_role) || r.team_role === "admin") return [];
    return [{ team: r.team_key, role: r.team_role }];
  });
  const teams: Team[] = [...new Set(memberships.map((m) => m.team))].filter(isTeam);
  if (role !== "admin" && teams.length === 0) return null;
  if (!base.is_active) return null;
  return {
    sub: base.subject,
    name: base.name || base.subject,
    email: base.email ?? undefined,
    role,
    memberships,
    teams: teams.length ? teams : [...TEAMS],
    db: true,
  };
}

/**
 * Verifies a username + password against the users table (bcrypt). Returns the
 * session user or null. Brute-force protection: after MAX_FAILS failed attempts
 * the key (ip|username) is locked for 5 minutes.
 */
export async function verifyLocalCredentials(
  username: string,
  password: string,
  attemptKey: string,
): Promise<User | null> {
  if (isLocked(attemptKey)) return null;
  if (!username || !password) return null;
  const rows = await rowsBy(username, "");
  const base = rows[0];
  if (!base || !base.password_hash) {
    registerFail(attemptKey);
    return null;
  }
  const ok = await bcrypt.compare(password, base.password_hash);
  if (!ok) {
    registerFail(attemptKey);
    return null;
  }
  const user = toUser(rows);
  if (!user) {
    registerFail(attemptKey);
    return null;
  }
  clearFailures(attemptKey);
  return user;
}

/** Reads hashing cost from config (default 12). */
export function hashPassword(password: string, cost: number = getConfig().LOCAL_BCRYPT_COST): Promise<string> {
  return bcrypt.hash(password, cost);
}
