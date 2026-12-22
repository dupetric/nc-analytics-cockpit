/**
 * Schema smoke test WITHOUT a real PostgreSQL: `npm run db:smoke`
 * Runs the migration files against embedded PostgreSQL (PGlite) and
 * performs a small insert/read round trip. Fails when the schema is broken.
 */
import { PGlite } from "@electric-sql/pglite";
import { runMigrations } from "../src/lib/db/migrate";

async function main() {
  const pool = new PGlite();

  try {
    const applied = await runMigrations({
      async query<T>(sql: string, params?: unknown[]) {
        const result = await pool.query<T>(sql, params);
        return { rows: result.rows, rowCount: result.affectedRows ?? null };
      },
    });
    console.log(`Migrationen angewendet: ${applied.length > 0 ? applied.join(", ") : "keine"}`);
    if (applied.length === 0) throw new Error("Schema-Test hat keine Migrationen angewendet.");

    const payload = JSON.stringify({ team: "basic", generatedAt: new Date().toISOString() });
    await pool.query(
      `INSERT INTO snapshots (team, generated_at, data_as_of, source, payload)
       VALUES ('basic', now(), now(), 'mock', $1::jsonb)`,
      [payload],
    );

    const snapshots = (await pool.query(`SELECT count(*)::text AS n FROM snapshots`)) as {
      rows: Array<{ n: string }>;
    };
    console.log(`snapshots nach Insert: ${snapshots.rows[0]?.n}`);

    const read = (await pool.query(
      `SELECT payload FROM snapshots WHERE team = 'basic' ORDER BY generated_at DESC LIMIT 1`,
    )) as { rows: Array<{ payload: unknown }> };
    const round = JSON.stringify(read.rows[0]?.payload);
    if (!round || round === "null") {
      throw new Error("Round-Trip hat keinen Wert zurückgegeben.");
    }
    console.log("Round-Trip (write → read) ok, Tabellenumfang:");

    for (const table of [
      "snapshots",
      "metric_daily",
      "metric_hourly",
      "users",
      "data_sources",
      "reports",
      "report_runs",
      "cube_definitions",
      "source_tables",
      "dashboards",
      "sync_jobs",
      "sync_runs",
    ]) {
      const r = (await pool.query(`SELECT count(*)::text AS n FROM ${table}`)) as {
        rows: Array<{ n: string }>;
      };
      console.log(`  ${table}: ${r.rows[0]?.n} Zeilen`);
    }

    console.log("Schema-Smoke-Test bestanden.");
  } finally {
    await pool.close();
  }
}

main().catch((err) => {
  console.error(`Schema-Smoke-Test fehlgeschlagen: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
