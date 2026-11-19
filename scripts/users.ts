/**
 * User management (AUTH_MODE=local): `npm run users -- <cmd> …`
 *
 *   add  <username> <name> <globalRole> [team:role …] [--password=PW]
 *   passwd <username> [--password=PW]
 *   list
 *   rm <username>
 *
 * globalRole: employee | teamlead | head_of | report_editor | admin
 *   - `admin` braucht KEINE Teammitgliedschaft (voller Systemzugriff).
 *   - Jede andere Rolle braucht >= 1 Mitgliedschaft `team:role`
 *     (ein Benutzer kann in verschiedenen Teams verschiedene Rollen haben).
 *     Die role je Team: employee | teamlead | head_of | report_editor (nie admin).
 *     Ohne ":role" wird die globale Rolle verwendet, wenn sie eine Team-Rolle ist.
 *     Beispiel: `users add max "Max" employee basic:teamlead technical:report_editor`
 *
 * Teams werden aus der teams-Tabelle validiert (Subteams erlaubt). Passwort:
 * --password=…, oder USER_PASSWORD, oder interaktive Eingabe.
 */
import { loadEnvConfig } from "@next/env";
import * as readline from "node:readline/promises";
import { getConfig } from "../src/lib/config";
import { closePool, getPool, query } from "../src/lib/db/pool";
import { hashPassword } from "../src/lib/local-auth";
import { isAdmin, isGlobalRole, GLOBAL_ROLES, isTeamRole, ROLE_LABEL, ROLES, type Role } from "../src/lib/roles";

loadEnvConfig(process.cwd());

type UserRow = {
  subject: string;
  username: string | null;
  email: string | null;
  name: string;
  role: string;
  is_active: boolean;
  memberships: string | null; // "team:role,team:role" (aggregiert)
};

function splitPasswordArg(args: string[]): { args: string[]; password?: string } {
  let password: string | undefined;
  const rest: string[] = [];
  for (const a of args) {
    if (a.startsWith("--password=")) password = a.slice("--password=".length);
    else if (a === "--password" ) {
      // handled below with the next value
      rest.push(a);
    } else rest.push(a);
  }
  // support "--password value"
  const withPassword = rest;
  if (password !== undefined) return { args: withPassword, password };
  const idx = withPassword.indexOf("--password");
  if (idx !== -1 && withPassword[idx + 1] !== undefined) {
    password = withPassword[idx + 1];
    withPassword.splice(idx, 2);
  }
  return { args: withPassword, password };
}

async function promptPassword(username: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(`Passwort für ${username}: `, { signal: AbortSignal.timeout(60000) });
  } finally {
    rl.close();
  }
}

async function resolvePassword(username: string, arg?: string): Promise<string> {
  if (arg) return arg;
  if (process.env.USER_PASSWORD) return process.env.USER_PASSWORD;
  return promptPassword(username);
}

type MembershipInput = { team: string; role: Exclude<Role, "admin"> };

async function resolveMemberships(
  globalRole: Role,
  raw: string[],
): Promise<MembershipInput[] | null> {
  if (isAdmin(globalRole)) return []; // admin braucht keine Mitgliedschaft
  if (raw.length === 0) {
    console.error(`Rolle "${globalRole}" braucht mindestens eine Teammitgliedschaft (team:role).`);
    return null;
  }
  const validTeamRoles = new Set<string>(ROLES.filter(isTeamRole));
  const out: MembershipInput[] = [];
  const seen = new Set<string>();
  for (const arg of raw) {
    const [team = "", roleRaw] = arg.includes(":") ? arg.split(":") : [arg, globalRole];
    if (!team) {
      console.error(`Ungültige Mitgliedschaft: "${arg}"`);
      return null;
    }
    if (seen.has(team)) {
      console.error(`Team "${team}" doppelt – eine Rolle je Team.`);
      return null;
    }
    if (!validTeamRoles.has(roleRaw)) {
      console.error(`Ungültige Team-Rolle "${roleRaw}" für "${team}" – erlaubt: ${ROLES.filter(isTeamRole).join(", ")}`);
      return null;
    }
    seen.add(team);
    out.push({ team, role: roleRaw as Exclude<Role, "admin"> });
  }
  return out;
}

async function ensureTeamsExist(memberships: MembershipInput[]): Promise<boolean> {
  if (memberships.length === 0) return true;
  const keys = memberships.map((m) => m.team);
  const found = await query<{ key: string }>(`SELECT key FROM teams WHERE key = ANY($1)`, [keys]);
  const foundSet = new Set(found.map((r) => r.key));
  for (const k of keys) {
    if (!foundSet.has(k)) {
      console.error(`Team "${k}" existiert nicht in der teams-Tabelle.`);
      return false;
    }
  }
  return true;
}

async function cmdAdd(args: string[]): Promise<void> {
  const { args: rest, password: pwArg } = splitPasswordArg(args);
  const [username, name = "", globalRoleRaw = "", ...membershipRaw] = rest;
  if (!username || !name || !isGlobalRole(globalRoleRaw)) {
    console.error(
      "Nutzung: users add <username> <name> <globalRole> [team:role …] [--password=…]\n" +
        `globalRole: ${GLOBAL_ROLES.join(" | ")}. admin ohne Team; sonst >= 1 × team:role ` +
        `(team-Rollen: ${ROLES.filter(isTeamRole).join(", ")}).`,
    );
    process.exitCode = 1;
    return;
  }
  const globalRole = globalRoleRaw as Role;
  const memberships = await resolveMemberships(globalRole, membershipRaw);
  if (!memberships) {
    process.exitCode = 1;
    return;
  }
  if (!(await ensureTeamsExist(memberships)).valueOf()) {
    process.exitCode = 1;
    return;
  }

  const password = await resolvePassword(username, pwArg);
  if (password.length < 8) {
    console.error("Passwort muss mindestens 8 Zeichen lang sein.");
    process.exitCode = 1;
    return;
  }

  const pool = getPool();
  try {
    const existing = await query<{ n: string }>(
      `SELECT count(*)::text AS n FROM users WHERE lower(username) = lower($1) OR subject = $1`,
      [username],
    );
    if (Number(existing[0]?.n ?? 0) > 0) {
      console.error(`Benutzer "${username}" existiert bereits.`);
      process.exitCode = 1;
      return;
    }
    const insert = await pool.query(
      `INSERT INTO users (subject, username, name, role, password_hash)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [username, username, name, globalRole, await hashPassword(password)],
    );
    const userId = insert.rows[0].id;
    for (const m of memberships) {
      await pool.query(
        `INSERT INTO user_teams (user_id, team_id, role)
         SELECT $1, t.id, $2 FROM teams t WHERE t.key = $3`,
        [userId, m.role, m.team],
      );
    }
    const membershipsTxt = memberships.map((m) => `${m.team}:${m.role}`).join(", ") || "(keine – admin)";
    console.log(`Benutzer angelegt: ${username} (global ${globalRole}, Mitgliedschaften: ${membershipsTxt})`);
  } finally {
    await closePool();
  }
}

async function cmdPasswd(args: string[]): Promise<void> {
  const { args: rest, password: pwArg } = splitPasswordArg(args);
  const [username] = rest;
  if (!username) {
    console.error("Nutzung: users passwd <username> [--password=…]");
    process.exitCode = 1;
    return;
  }
  const password = await resolvePassword(username, pwArg);
  if (password.length < 8) {
    console.error("Passwort muss mindestens 8 Zeichen lang sein.");
    process.exitCode = 1;
    return;
  }
  const pool = getPool();
  try {
    const res = await pool.query(
      `UPDATE users SET password_hash = $2, updated_at = now() WHERE lower(username) = lower($1)`,
      [username, await hashPassword(password)],
    );
    if (res.rowCount === 0) {
      console.error(`Benutzer "${username}" nicht gefunden.`);
      process.exitCode = 1;
      return;
    }
    console.log(`Passwort für "${username}" aktualisiert.`);
  } finally {
    await closePool();
  }
}

async function cmdList(): Promise<void> {
  const pool = getPool();
  try {
    const rows = await query<UserRow>(
      `SELECT u.subject, u.username, u.email, u.name, u.role, u.is_active,
              COALESCE(string_agg(t.key || ':' || ut.role, ', ' ORDER BY t.key), '') AS memberships
         FROM users u
         LEFT JOIN user_teams ut ON ut.user_id = u.id
         LEFT JOIN teams t ON t.id = ut.team_id
        GROUP BY u.id
        ORDER BY u.username, u.subject`,
    );
    if (rows.length === 0) {
      console.log("Keine Benutzer vorhanden.");
      return;
    }
    for (const r of rows) {
      const label = ROLE_LABEL[r.role as keyof typeof ROLE_LABEL] ?? r.role;
      const member = r.memberships
        ? r.memberships.split(", ").map((m) => {
            const [team, role] = m.split(":");
            return `${team}(${ROLE_LABEL[role as keyof typeof ROLE_LABEL] ?? role})`;
          }).join(", ")
        : "(keine – admin)";
      console.log(`${r.username ?? r.subject}\t${r.name}\t${label}\t[${member}]${r.is_active ? "" : "\tinaktiv"}`);
    }
  } finally {
    await closePool();
  }
}

async function cmdRm(args: string[]): Promise<void> {
  const [username] = args;
  if (!username) {
    console.error("Nutzung: users rm <username>");
    process.exitCode = 1;
    return;
  }
  const pool = getPool();
  try {
    const res = await pool.query(`DELETE FROM users WHERE lower(username) = lower($1) OR subject = $1`, [username]);
    if (res.rowCount === 0) {
      console.error(`Benutzer "${username}" nicht gefunden.`);
      process.exitCode = 1;
      return;
    }
    console.log(`Benutzer "${username}" gelöscht.`);
  } finally {
    await closePool();
  }
}

async function main() {
  const [, , cmd, ...args] = process.argv;
  const cfg = getConfig();
  if (!cfg.DATABASE_URL) {
    console.error("Kein DATABASE_URL gesetzt – Benutzer werden in der Datenbank verwaltet.");
    process.exitCode = 1;
    return;
  }
  switch (cmd) {
    case "add":
      return cmdAdd(args);
    case "passwd":
      return cmdPasswd(args);
    case "list":
      return cmdList();
    case "rm":
      return cmdRm(args);
    default:
      console.error("Nutzung: users <add|passwd|list|rm> …");
      process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
