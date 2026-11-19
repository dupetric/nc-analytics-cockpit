/**
 * Database status + smoke check: `npm run db:status`
 * Shows whether the history store is enabled and reachable.
 */
import { loadEnvConfig } from "@next/env";
import { getConfig } from "../src/lib/config";

loadEnvConfig(process.cwd());

async function main() {
  const cfg = getConfig();

  if (!cfg.DATABASE_URL) {
    console.log("Database  : deaktiviert (kein DATABASE_URL)");
    console.log("Speicher  : JSON-Datei-Fallback (REPORTS_DIR)");
    console.log("Hinweis   : lokale DB via `docker compose -f docker-compose.yml up -d`,");
    console.log("            danach DATABASE_URL=postgres://cockpit:cockpit@localhost:5432/cockpit setzen");
    return;
  }

  const { getPool, closePool, query } = await import("../src/lib/db/pool");

  let parsed: URL;
  try {
    parsed = new URL(cfg.DATABASE_URL);
  } catch {
    console.error("DATABASE_URL ist keine gültige URL.");
    process.exitCode = 1;
    return;
  }

  console.log(`Database  : ${parsed.host}${parsed.pathname === "/" ? "" : parsed.pathname}`);

  const pool = getPool();
  try {
    await query<{ ok: number }>(`SELECT 1 AS ok`);
    const version = await query<{ version: string }>(`SELECT version()`);
    const match = version[0]?.version.match(/PostgreSQL\s+([\d.]+)/);
    console.log(`Verbindung: ok${match ? ` (PostgreSQL ${match[1]})` : ""}`);

    try {
      const mig = await query<{ n: string }>(`SELECT count(*)::text AS n FROM _migrations`);
      console.log(`Migrationen: ${mig[0]?.n ?? "0"} angewendet`);
    } catch {
      console.log("Migrationen: noch keine – bitte `npm run db:migrate` ausführen");
    }

    const snapshots = await query<{ n: string }>(`SELECT count(*)::text AS n FROM snapshots`).catch(() => null);
    console.log(`Snapshots in DB: ${snapshots?.[0]?.n ?? "?"}`);
  } catch (err) {
    console.error(`Verbindung: fehlgeschlagen – ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  } finally {
    await closePool();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
