/**
 * Applies pending database migrations: `npm run db:migrate`
 * Requires DATABASE_URL to be set (falls back to error).
 */
import { loadEnvConfig } from "@next/env";
import { migrateDatabase } from "../src/lib/db/migrate";

loadEnvConfig(process.cwd());

async function main() {
  const applied = await migrateDatabase();
  if (applied.length === 0) {
    console.log("Keine ausstehenden Migrationen – Datenbank ist aktuell.");
  } else {
    console.log(`Angewendete Migrationen: ${applied.join(", ")}`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
