/**
 * Personal access tokens (API/MCP, Issue #10): `npm run tokens -- <cmd> …`
 *
 *   create <username> [--name=…] [--scopes=situation,reports,…] [--days=N]
 *        Erzeugt einen Token und gibt das Secret EINMALIG aus (nur der Hash
 *        wird gespeichert). Scopes: read (= alle Lese-Tools, Standard), * oder
 *        eine Liste aus situation, actions, teamstats, reports, forecast.
 *   list
 *   revoke <id>
 */
import { loadEnvConfig } from "@next/env";
import { createToken, listTokens, revokeToken } from "../src/lib/api/tokens";
import { getConfig } from "../src/lib/config";
import { closePool, query } from "../src/lib/db/pool";

loadEnvConfig(process.cwd());

function flag(args: string[], name: string): string | undefined {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : undefined;
}

async function cmdCreate(args: string[]): Promise<void> {
  const username = args[0];
  const name = flag(args, "name");
  const scopesRaw = flag(args, "scopes");
  const days = Number(flag(args, "days") ?? "");
  if (!username) {
    console.error("Nutzung: tokens create <username> [--name=…] [--scopes=…] [--days=N]");
    process.exitCode = 1;
    return;
  }
  const rows = await query<{ id: string }>(`SELECT id FROM users WHERE lower(username) = lower($1)`, [username]);
  if (rows.length === 0) {
    console.error(`Benutzer "${username}" nicht gefunden.`);
    process.exitCode = 1;
    return;
  }
  const userId = Number(rows[0].id);
  const scopes = scopesRaw ? scopesRaw.split(",") : [];
  const { secret } = await createToken({
    userId,
    name: name || username,
    scopes,
    expiresInDays: Number.isFinite(days) && days > 0 ? days : null,
  });
  console.log(`Token erstellt (scopes: ${scopesRaw || "read"}):\n`);
  console.log(`  ${secret}\n`);
  console.log(`Speichere das Secret – es wird nur dieses eine Mal angezeigt.`);
  if (!scopesRaw) console.log(`Tipp: Scopes einschränken, z. B. --scopes=reports,forecast.`);
}

async function cmdList(): Promise<void> {
  const rows = await listTokens();
  if (rows.length === 0) {
    console.log("Keine Tokens vorhanden.");
    return;
  }
  console.log(`ID\tBenutzer\tName\tScopes\tErstellt\tLäuft ab\tZuletzt genutzt\tWiderrufen`);
  for (const r of rows) {
    console.log(
      [r.id, r.username ?? "?", r.name, r.scopes, r.createdAt?.slice(0, 10), r.expiresAt?.slice(0, 10) ?? "–", r.lastUsedAt?.slice(0, 10) ?? "–", r.revokedAt ? "ja" : "–"].join("\t"),
    );
  }
}

async function cmdRevoke(args: string[]): Promise<void> {
  const id = Number(args[0]);
  if (!Number.isFinite(id)) {
    console.error("Nutzung: tokens revoke <id>");
    process.exitCode = 1;
    return;
  }
  await revokeToken(id);
  console.log(`Token ${id} widerrufen.`);
}

async function main() {
  const [, , cmd, ...args] = process.argv;
  if (!getConfig().DATABASE_URL) {
    console.error("Kein DATABASE_URL – Tokens liegen in der Datenbank.");
    process.exitCode = 1;
    return;
  }
  switch (cmd) {
    case "create":
      return cmdCreate(args);
    case "list":
      return cmdList();
    case "revoke":
      return cmdRevoke(args);
    default:
      console.error("Nutzung: tokens <create|list|revoke> …\nScopes: read | * | situation, actions, teamstats, reports, forecast");
      process.exitCode = 1;
  }
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => closePool().catch(() => undefined));
