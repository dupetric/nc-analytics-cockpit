/**
 * Local user management (AUTH_MODE=local): `npm run users -- <cmd> …`
 *
 *   add  <username> <name> <teams> <role> [password]   create a local user
 *   passwd <username> [password]                       set/reset the password
 *   list                                               show all users
 *   rm <username>                                      delete a user
 *
 * Password: pass as last argument, or set USER_PASSWORD. When both are missing
 * and a terminal is attached, the password is prompted (hidden input).
 *
 * teams: comma-separated cockpit teams (basic, technical). role: employee |
 * teamlead | head_of_cs | admin.
 */
import { loadEnvConfig } from "@next/env";
import * as readline from "node:readline/promises";
import { getConfig } from "../src/lib/config";
import { getPool, closePool, query } from "../src/lib/db/pool";
import { hashPassword } from "../src/lib/local-auth";
import { isRole, ROLES, ROLE_LABEL } from "../src/lib/roles";
import { isTeam, TEAMS, TEAM_LABEL } from "../src/lib/teams";

loadEnvConfig(process.cwd());

type UserRow = { subject: string; username: string | null; email: string | null; name: string; teams: string; role: string; is_active: boolean };

async function promptPassword(username: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(`Passwort für ${username}: `, { signal: AbortSignal.timeout(60000) });
  } finally {
    rl.close();
  }
}

function resolvePassword(username: string, arg?: string): Promise<string> {
  if (arg) return Promise.resolve(arg);
  if (process.env.USER_PASSWORD) return Promise.resolve(process.env.USER_PASSWORD);
  return promptPassword(username);
}

async function cmdAdd(args: string[]): Promise<void> {
  const [username, name, teamsRaw = "", roleRaw = "", ...rest] = args;
  if (!username || !name || !roleRaw) {
    console.error("Nutzung: users add <username> <name> <teams> <role> [passwort]");
    process.exitCode = 1;
    return;
  }
  const teams = teamsRaw.split(",").map((s) => s.trim()).filter(isTeam);
  const isLeaderRole = roleRaw === "head_of_cs" || roleRaw === "admin";
  if (teams.length === 0 && !isLeaderRole) {
    console.error(`Ungültige Teams: "${teamsRaw}" – erlaubt: ${TEAMS.join(", ")}. Für head_of_cs/admin darf teams leer bleiben.`);
    process.exitCode = 1;
    return;
  }
  if (!isRole(roleRaw)) {
    console.error(`Ungültige Rolle: "${roleRaw}" – erlaubt: ${ROLES.join(", ")}`);
    process.exitCode = 1;
    return;
  }
  const password = await resolvePassword(username, rest[0]);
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
    const res = await pool.query(
      `INSERT INTO users (subject, username, email, name, teams, role, password_hash)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING subject`,
      [username, username, null, name, teams.join(","), roleRaw, await hashPassword(password)],
    );
    console.log(`Benutzer angelegt: ${res.rows[0].subject} (${roleRaw}, Teams: ${teams.join(",") || "alle (Rolle)"})`);
  } finally {
    await closePool();
  }
}

async function cmdPasswd(args: string[]): Promise<void> {
  const [username, ...rest] = args;
  if (!username) {
    console.error("Nutzung: users passwd <username> [passwort]");
    process.exitCode = 1;
    return;
  }
  const password = await resolvePassword(username, rest[0]);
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
      `SELECT subject, username, email, name, teams, role, is_active FROM users ORDER BY username, subject`,
    );
    if (rows.length === 0) {
      console.log("Keine Benutzer vorhanden.");
      return;
    }
    for (const r of rows) {
      const label = ROLE_LABEL[r.role as keyof typeof ROLE_LABEL] ?? r.role;
      const teams = r.teams ? r.teams.split(",").map((t) => TEAM_LABEL[t as keyof typeof TEAM_LABEL] ?? t).join(", ") : "–";
      console.log(
        `${r.username ?? r.subject}\t${r.name}\t${label}\t[${teams}]${r.is_active ? "" : "\tinaktiv"}`,
      );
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
