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

    await pool.query(
      `INSERT INTO audit_logs (actor_sub, actor_name, action, target_type, target_id, outcome, meta)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
      ["smoke-admin", "Smoke Admin", "smoke.check", "system", "0008", "ok", JSON.stringify({ check: true })],
    );
    const auditRead = (await pool.query(
      `SELECT actor_sub, action, outcome, meta FROM audit_logs WHERE action = 'smoke.check' ORDER BY id DESC LIMIT 1`,
    )) as { rows: Array<{ actor_sub: string; action: string; outcome: string; meta: unknown }> };
    if (auditRead.rows[0]?.actor_sub !== "smoke-admin" || auditRead.rows[0]?.outcome !== "ok") {
      throw new Error("audit_logs Round-Trip fehlgeschlagen.");
    }

    await pool.query(
      `INSERT INTO user_home_layouts (sub_hash, payload)
       VALUES ($1, $2::jsonb)`,
      ["a".repeat(32), JSON.stringify({ v: 3, tiles: [], hidden: [], updatedAt: new Date().toISOString() })],
    );
    const homeRead = (await pool.query(
      `SELECT sub_hash FROM user_home_layouts WHERE sub_hash = $1`,
      ["a".repeat(32)],
    )) as { rows: Array<{ sub_hash: string }> };
    if (homeRead.rows[0]?.sub_hash !== "a".repeat(32)) {
      throw new Error("user_home_layouts Round-Trip fehlgeschlagen.");
    }

    await pool.query(
      `INSERT INTO dashboard_spaces (id, name, roles) VALUES ($1, $2, $3::jsonb)`,
      ["smoke1", "Smoke Space", JSON.stringify(["teamlead"])],
    );
    const spaceRead = (await pool.query(
      `SELECT roles FROM dashboard_spaces WHERE id = 'smoke1'`,
    )) as { rows: Array<{ roles: unknown }> };
    if (!Array.isArray(spaceRead.rows[0]?.roles) || spaceRead.rows[0]?.roles[0] !== "teamlead") {
      throw new Error("dashboard_spaces.roles Round-Trip fehlgeschlagen.");
    }

    await pool.query(
      `INSERT INTO alert_rules (name, kind, report_slug, schedule, channel, owner_sub, owner_name)
       VALUES ($1, 'digest', 'demo', $2::jsonb, $3::jsonb, 'smoke-admin', 'Smoke Admin')`,
      ["Smoke Digest", JSON.stringify({ mode: "daily", time: "08:00" }), JSON.stringify({ type: "webhook", format: "generic", url: "https://example.invalid/hook" })],
    );
    await pool.query(
      `INSERT INTO alert_deliveries (rule_id, rule_name, kind, trigger_kind, status, measured_value, summary, duration_ms)
       VALUES (1, 'Smoke Digest', 'digest', 'test', 'sent', 42, 'ok', 15)`,
    );

    const appTables = (await pool.query(
      `SELECT tablename FROM pg_tables WHERE schemaname = current_schema() AND tablename <> '_migrations' ORDER BY tablename`,
    )) as { rows: Array<{ tablename: string }> };
    if (appTables.rows.length !== 22) {
      throw new Error(`Erwartet 22 Anwendungstabellen, gefunden: ${appTables.rows.length} (${appTables.rows.map((r) => r.tablename).join(", ")})`);
    }
    console.log(`Round-Trip (write → read) ok, Tabellenumfang (${appTables.rows.length} Tabellen):`);

    for (const table of [
      "users",
      "teams",
      "user_teams",
      "tokens",
      "settings",
      "data_sources",
      "source_tables",
      "cube_definitions",
      "dashboard_spaces",
      "dashboards",
      "user_home_layouts",
      "report_folders",
      "reports",
      "report_runs",
      "snapshots",
      "metric_daily",
      "metric_hourly",
      "sync_jobs",
      "sync_runs",
      "audit_logs",
      "alert_rules",
      "alert_deliveries",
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
