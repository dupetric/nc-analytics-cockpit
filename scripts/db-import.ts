/**
 * Imports existing JSON reports (REPORTS_DIR/<team>/latest.json) into the
 * PostgreSQL history store: `npm run db:import [basic|technical]`
 * Requires DATABASE_URL to be set. Dual-writes so the JSON files stay in sync.
 */
import { loadEnvConfig } from "@next/env";
import { getConfig } from "../src/lib/config";
import { snapshotSchema } from "../src/lib/report/schema";
import { loadSnapshotFile, saveSnapshot } from "../src/lib/report/store";
import { isTeam, TEAMS } from "../src/lib/teams";

loadEnvConfig(process.cwd());

async function main() {
  const cfg = getConfig();
  if (!cfg.DATABASE_URL) {
    console.error("DATABASE_URL ist nicht gesetzt – Import wird übersprungen.");
    process.exitCode = 1;
    return;
  }

  const arg = process.argv[2];
  const teams = isTeam(arg) ? [arg] : [...TEAMS];
  let imported = 0;
  let skipped = 0;

  for (const team of teams) {
    const file = await loadSnapshotFile(team);
    if (!file) {
      console.log(`${team}: keine latest.json gefunden (übersprungen)`);
      skipped++;
      continue;
    }
    const parsed = snapshotSchema.safeParse(file);
    if (!parsed.success) {
      console.error(`${team}: gespeicherte Datei ungültig – ${parsed.error.message}`);
      skipped++;
      continue;
    }
    await saveSnapshot(parsed.data);
    console.log(`${team}: importiert (${parsed.data.generatedAt})`);
    imported++;
  }

  console.log(`Fertig – ${imported} importiert, ${skipped} übersprungen.`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
