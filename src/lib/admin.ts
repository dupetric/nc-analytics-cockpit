import { getPool, query } from "./db/pool";
import { isAdmin, isGlobalRole, isRole, isTeamRole, type Role } from "./roles";
import { hashPassword } from "./local-auth";
import type { Membership } from "./session";

/*
 * DB access + validation for the admin settings page (Issue #7).
 * Every route must check admin itself (`isAdmin(user.role)`); this module
 * never checks permissions – it only reads/writes and validates the data.
 */

export type AdminUser = {
  id: number;
  subject: string;
  username: string | null;
  name: string;
  email: string | null;
  role: Role;
  is_active: boolean;
  memberships: Membership[];
};

export type AdminTeam = {
  id: number;
  key: string;
  name: string;
  parentId: number | null;
  parentKey: string | null;
  childCount: number;
  memberCount: number;
};

const USERNAME_RE = /^[A-Za-z0-9._-]{2,64}$/;
const TEAM_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function validatePassword(password: unknown): string | null {
  if (typeof password !== "string" || password.length < 8) {
    return "Passwort muss mindestens 8 Zeichen lang sein.";
  }
  return null;
}

/** Validates a memberships payload: known teams, per-team role (never admin), no duplicates. */
export async function resolveMemberships(raw: unknown, teamKeysRow?: readonly { key: string }[]): Promise<{ team: string; role: Exclude<Role, "admin"> }[] | string> {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) return "Mitgliedschaften müssen eine Liste sein.";
  const out: { team: string; role: Exclude<Role, "admin"> }[] = [];
  const seen = new Set<string>();
  const known = teamKeysRow ? new Set(teamKeysRow.map((t) => t.key)) : await query<{ key: string }>(`SELECT key FROM teams`).then((r) => new Set(r.map((t) => t.key)));
  for (const item of raw) {
    const m = item as Partial<Membership>;
    if (typeof m?.team !== "string" || !m.team || typeof m.role !== "string") {
      return "Ungültige Mitgliedschaft (team:role erwartet).";
    }
    if (!known.has(m.team)) return `Team "${m.team}" existiert nicht.`;
    if (!isTeamRole(m.role)) return `Ungültige Team-Rolle "${m.role}".`;
    if (seen.has(m.team)) return `Team "${m.team}" doppelt – eine Rolle je Team.`;
    seen.add(m.team);
    out.push({ team: m.team, role: m.role });
  }
  return out;
}

function membershipFromJson(m: unknown): Membership | null {
  const mm = m as Partial<Membership>;
  return typeof mm?.team === "string" && mm.team && isRole(mm.role) ? { team: mm.team, role: mm.role } : null;
}

// ── Users ──────────────────────────────────────────────────────────────────

export async function listUsers(): Promise<AdminUser[]> {
  const rows = await query<{ id: number; subject: string; username: string | null; name: string; email: string | null; role: string; is_active: boolean; memberships: unknown }>(
    `WITH m AS (
       SELECT ut.user_id,
              jsonb_agg(jsonb_build_object('team', t.key, 'role', ut.role) ORDER BY t.key) AS memberships
         FROM user_teams ut JOIN teams t ON t.id = ut.team_id
        GROUP BY ut.user_id
     )
     SELECT u.id, u.subject, u.username, u.name, u.email, u.role, u.is_active,
            COALESCE(m.memberships, '[]'::jsonb) AS memberships
       FROM users u LEFT JOIN m ON m.user_id = u.id
      ORDER BY lower(coalesce(u.username, u.subject))`,
  );
  return rows.map((r) => ({
    id: Number(r.id),
    subject: r.subject,
    username: r.username,
    name: r.name,
    email: r.email,
    role: isRole(r.role) ? r.role : "employee",
    is_active: r.is_active,
    memberships: Array.isArray(r.memberships) ? r.memberships.map(membershipFromJson).filter((m): m is Membership => !!m) : [],
  }));
}

export async function createUser(input: {
  username: string;
  name: string;
  email?: string | null;
  role: string;
  password: string;
  memberships: unknown;
}): Promise<AdminUser> {
  if (!USERNAME_RE.test(input.username)) return Promise.reject(new Error("Ungültiger Benutzername (2–64 Zeichen, Buchstaben/Ziffern/._-)."));
  if (!input.name.trim()) return Promise.reject(new Error("Name darf nicht leer sein."));
  const pwErr = validatePassword(input.password);
  if (pwErr) return Promise.reject(new Error(pwErr));
  const roleErr = isGlobalRole(input.role) ? null : "Ungültige globale Rolle (nur employee | admin).";
  if (roleErr) return Promise.reject(new Error(roleErr));
  const role = input.role as Role;

  const known = await query<{ key: string }>(`SELECT key FROM teams`);
  const resolved = await resolveMemberships(input.memberships, known);
  if (typeof resolved === "string") return Promise.reject(new Error(resolved));
  let memberships = resolved;
  if (isAdmin(role)) {
    memberships = []; // admin braucht keine Mitgliedschaften
  } else if (memberships.length === 0) {
    return Promise.reject(new Error("Nur admin darf ohne Teammitgliedschaft existieren."));
  }

  const dup = await query<{ n: string }>(
    `SELECT count(*)::text AS n FROM users WHERE lower(username) = lower($1) OR subject = $2`,
    [input.username, input.username],
  );
  if (Number(dup[0]?.n ?? 0) > 0) return Promise.reject(new Error(`Benutzer "${input.username}" existiert bereits.`));

  const pool = getPool();
  const inserted = await pool.query(
    `INSERT INTO users (subject, username, name, email, role, password_hash)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [input.username, input.username, input.name.trim(), input.email?.trim() || null, role, await hashPassword(input.password)],
  );
  const id = Number(inserted.rows[0].id);
  for (const m of memberships) {
    await pool.query(`INSERT INTO user_teams (user_id, team_id, role) SELECT $1, t.id, $2 FROM teams t WHERE t.key = $3`, [id, m.role, m.team]);
  }
  const user = (await listUsers()).find((u) => u.id === id);
  if (!user) return Promise.reject(new Error("Benutzer konnte nicht geladen werden."));
  return user;
}

function toDbRole(role: string): Role {
  return isRole(role) ? role : "employee";
}

export async function updateUser(
  id: number,
  patch: { name?: string; email?: string | null; role?: string; is_active?: boolean; memberships?: unknown },
): Promise<AdminUser> {
  const rows = await query<{ id: number; role: string }>(`SELECT id, role FROM users WHERE id = $1`, [id]);
  if (rows.length === 0) return Promise.reject(new Error("Benutzer nicht gefunden."));
  const currentRole = toDbRole(rows[0].role);

  const role = patch.role !== undefined ? toDbRole(patch.role) : currentRole;
  if (patch.role !== undefined && !isGlobalRole(patch.role)) {
    return Promise.reject(new Error("Ungültige globale Rolle (nur employee | admin)."));
  }

  // Validate everything BEFORE writing, so a failed request never mutates.
  const isAdminRole = isAdmin(role);
  let membershipsPlan: { team: string; role: Exclude<Role, "admin"> }[] | "keep" = "keep";
  if (isAdminRole) {
    membershipsPlan = []; // admin braucht keine Mitgliedschaften
  } else if (patch.memberships !== undefined) {
    const known = await query<{ key: string }>(`SELECT key FROM teams`);
    const resolved = await resolveMemberships(patch.memberships, known);
    if (typeof resolved === "string") return Promise.reject(new Error(resolved));
    membershipsPlan = resolved;
  }
  if (!isAdminRole) {
    const currentHas = await userHasAnyTeam(id);
    const teamsAfter = membershipsPlan !== "keep" ? membershipsPlan.length > 0 : currentHas;
    if (teamsAfter === false) {
      return Promise.reject(new Error("Nur admin darf ohne Teammitgliedschaft existieren."));
    }
  }

  const pool = getPool();
  const fields: string[] = [];
  const values: unknown[] = [];
  const push = (sql: string, v: unknown) => {
    fields.push(sql);
    values.push(v);
  };
  if (patch.name !== undefined) push(`name = $${values.length + 1}`, patch.name.trim());
  if (patch.email !== undefined) push(`email = $${values.length + 1}`, patch.email?.trim() || null);
  if (patch.role !== undefined) push(`role = $${values.length + 1}`, role);
  if (patch.is_active !== undefined) push(`is_active = $${values.length + 1}`, Boolean(patch.is_active));
  if (fields.length) {
    values.push(id);
    await pool.query(`UPDATE users SET ${fields.join(", ")}, updated_at = now() WHERE id = $${values.length}`, values);
  }

  if (membershipsPlan !== "keep") {
    await pool.query(`DELETE FROM user_teams WHERE user_id = $1`, [id]);
    for (const m of membershipsPlan) {
      await pool.query(`INSERT INTO user_teams (user_id, team_id, role) SELECT $1, t.id, $2 FROM teams t WHERE t.key = $3`, [id, m.role, m.team]);
    }
  }

  const user = (await listUsers()).find((u) => u.id === id);
  if (!user) return Promise.reject(new Error("Benutzer konnte nicht geladen werden."));
  return user;
}

async function userHasAnyTeam(id: number): Promise<boolean> {
  const rows = await query<{ n: string }>(`SELECT count(*)::text AS n FROM user_teams WHERE user_id = $1`, [id]);
  return Number(rows[0]?.n ?? 0) > 0;
}

export async function setUserPassword(id: number, password: string): Promise<void> {
  const pwErr = validatePassword(password);
  if (pwErr) return Promise.reject(new Error(pwErr));
  const pool = getPool();
  const res = await pool.query(
    `UPDATE users SET password_hash = $2, updated_at = now()
      WHERE id = $1 AND username IS NOT NULL`,
    [id, await hashPassword(password)],
  );
  if (res.rowCount === 0) {
    const has = await query<{ n: string }>(`SELECT count(*)::text AS n FROM users WHERE id = $1`, [id]);
    if (Number(has[0]?.n ?? 0) === 0) return Promise.reject(new Error("Benutzer nicht gefunden."));
    return Promise.reject(new Error("Nur lokale Benutzer (AUTH_MODE=local) haben ein Passwort."));
  }
}

export async function deleteUser(id: number): Promise<void> {
  const pool = getPool();
  const res = await pool.query(`DELETE FROM users WHERE id = $1`, [id]);
  if (res.rowCount === 0) return Promise.reject(new Error("Benutzer nicht gefunden."));
}

// ── Teams ──────────────────────────────────────────────────────────────────

export async function listTeams(): Promise<AdminTeam[]> {
  const rows = await query<{
    id: number; key: string; name: string; parent_id: number | null; parent_key: string | null;
    child_count: string; member_count: string;
  }>(
    `SELECT t.id, t.key, t.name, t.parent_id, p.key AS parent_key,
            (SELECT count(*) FROM teams c WHERE c.parent_id = t.id)::text AS child_count,
            (SELECT count(*) FROM user_teams ut WHERE ut.team_id = t.id)::text AS member_count
       FROM teams t LEFT JOIN teams p ON p.id = t.parent_id
      ORDER BY (t.parent_id IS NOT NULL), t.parent_id, t.name`,
  );
  return rows.map((r) => ({
    id: Number(r.id),
    key: r.key,
    name: r.name,
    parentId: r.parent_id === null ? null : Number(r.parent_id),
    parentKey: r.parent_key,
    childCount: Number(r.child_count),
    memberCount: Number(r.member_count),
  }));
}

/** True when `candidate` is the team `id` itself or one of its descendants (cycle check). */
async function isSelfOrDescendant(id: number, candidateId: number): Promise<boolean> {
  if (id === candidateId) return true;
  const rows = await query<{ id: number }>(
    `WITH RECURSIVE tree AS (
       SELECT id FROM teams WHERE parent_id = $1
       UNION ALL
       SELECT t.id FROM teams t JOIN tree tr ON t.parent_id = tr.id
     ) SELECT id FROM tree WHERE id = $2`,
    [id, candidateId],
  );
  return rows.length > 0;
}

export async function createTeam(input: { key: string; name: string; parentKey?: string | null }): Promise<AdminTeam> {
  if (!TEAM_KEY_RE.test(input.key.trim())) {
    return Promise.reject(new Error("Ungültiger Team-Key (a-z, 0-9, _ und –, 1–64)."));
  }
  if (!input.name.trim()) return Promise.reject(new Error("Name darf nicht leer sein."));
  const dup = await query<{ n: string }>(`SELECT count(*)::text AS n FROM teams WHERE key = $1`, [input.key.trim()]);
  if (Number(dup[0]?.n ?? 0) > 0) return Promise.reject(new Error(`Team-Key "${input.key}" existiert bereits.`));

  let parentId: number | null = null;
  if (input.parentKey) {
    const par = await query<{ id: number }>(`SELECT id FROM teams WHERE key = $1`, [input.parentKey.trim()]);
    if (par.length === 0) return Promise.reject(new Error(`Parent-Team "${input.parentKey}" existiert nicht.`));
    parentId = par[0].id;
  }

  const pool = getPool();
  const inserted = await pool.query(
    `INSERT INTO teams (key, name, parent_id) VALUES ($1, $2, $3) RETURNING id`,
    [input.key.trim(), input.name.trim(), parentId],
  );
  const team = (await listTeams()).find((t) => t.id === Number(inserted.rows[0].id));
  if (!team) return Promise.reject(new Error("Team konnte nicht geladen werden."));
  return team;
}

export async function updateTeam(
  id: number,
  patch: { name?: string; parentKey?: string | null },
): Promise<AdminTeam> {
  const rows = await query<{ id: number; key: string }>(`SELECT id, key FROM teams WHERE id = $1`, [id]);
  if (rows.length === 0) return Promise.reject(new Error("Team nicht gefunden."));

  const pool = getPool();
  const fields: string[] = [];
  const values: unknown[] = [];
  const push = (sql: string, v: unknown) => {
    fields.push(sql);
    values.push(v);
  };
  if (patch.name !== undefined) {
    if (!patch.name.trim()) return Promise.reject(new Error("Name darf nicht leer sein."));
    push(`name = $${values.length + 1}`, patch.name.trim());
  }
  if (patch.parentKey !== undefined) {
    let parentId: number | null = null;
    const parentKey = patch.parentKey?.trim() || null;
    if (parentKey) {
      const par = await query<{ id: number }>(`SELECT id FROM teams WHERE key = $1`, [parentKey]);
      if (par.length === 0) return Promise.reject(new Error(`Parent-Team "${parentKey}" existiert nicht.`));
      parentId = par[0].id;
      if (await isSelfOrDescendant(id, parentId)) {
        return Promise.reject(new Error("Ein Team kann nicht in sich selbst oder einen Unterbaum verschoben werden."));
      }
    }
    push(`parent_id = $${values.length + 1}`, parentId);
  }
  if (fields.length) {
    values.push(id);
    await pool.query(`UPDATE teams SET ${fields.join(", ")} WHERE id = $${values.length}`, values);
  }
  const team = (await listTeams()).find((t) => t.id === id);
  if (!team) return Promise.reject(new Error("Team konnte nicht geladen werden."));
  return team;
}

export async function deleteTeam(id: number): Promise<void> {
  const rows = await query<{ child_count: string; member_count: string }>(
    `SELECT (SELECT count(*) FROM teams c WHERE c.parent_id = $1)::text AS child_count,
            (SELECT count(*) FROM user_teams ut WHERE ut.team_id = $1)::text AS member_count`,
    [id],
  );
  const info = rows[0] ?? { child_count: "0", member_count: "0" };
  if (Number(info.child_count) > 0) return Promise.reject(new Error("Team hat Subteams und kann nicht gelöscht werden."));
  if (Number(info.member_count) > 0) return Promise.reject(new Error("Team hat Mitglieder – bitte zuerst umhängen."));
  const pool = getPool();
  const res = await pool.query(`DELETE FROM teams WHERE id = $1`, [id]);
  if (res.rowCount === 0) return Promise.reject(new Error("Team nicht gefunden."));
}
