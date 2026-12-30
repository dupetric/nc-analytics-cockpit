import { readdir } from "node:fs/promises";
import path from "node:path";
import type { PoolClient } from "pg";
import { getPool } from "../../src/lib/db/pool";
import { fail } from "./runtime";
import { checkRows, readRows, writeRows } from "./streams";

// Fixed application tables, in FK dependency order. Never execute SQL from a bundle.
export const tables = {
  users: "id",
  teams: "id",
  user_teams: "user_id,team_id",
  tokens: "id",
  settings: "key",
  data_sources: "id",
  source_tables: "id",
  cube_definitions: "id",
  dashboard_spaces: "id",
  dashboards: "slug",
  user_home_layouts: "sub_hash",
  report_folders: "id",
  reports: "id",
  report_runs: "id",
  snapshots: "id",
  metric_daily: "id",
  metric_hourly: "id",
  sync_jobs: "id",
  sync_runs: "id",
  audit_logs: "id",
  alert_rules: "id",
  alert_deliveries: "id",
} as const;
export type Table = keyof typeof tables;
export const names = Object.keys(tables) as Table[];
const serial = new Set<Table>([
  "users",
  "teams",
  "tokens",
  "data_sources",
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
]);
export const pgFile = (name: Table) => "pg-" + name + ".jsonl.gz";

export async function migrationFiles() {
  return (await readdir(path.join(__dirname, "../../migrations"))).filter((f) => f.endsWith(".sql")).sort();
}

export async function transaction<T>(
  mode: "backup" | "restore" | "import" | "preview",
  fn: (db: PoolClient) => Promise<T>,
) {
  const db = await getPool().connect();
  try {
    await db.query(mode === "backup" ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" : "BEGIN");
    await db.query("SET LOCAL TIME ZONE 'UTC'");
    await db.query("SET LOCAL DateStyle = 'ISO, YMD'");
    if (mode !== "backup") await db.query("LOCK TABLE " + names.join(",") + " IN SHARE ROW EXCLUSIVE MODE NOWAIT");
    const applied = await db.query("SELECT name FROM _migrations ORDER BY name");
    const files = await migrationFiles();
    if (JSON.stringify(applied.rows.map((r) => r.name).sort()) !== JSON.stringify(files))
      fail("Schema mismatch. Run db:migrate on a compatible database.");
    const result = await fn(db);
    await db.query(mode === "preview" ? "ROLLBACK" : "COMMIT");
    return result;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    db.release();
  }
}

async function* rows(db: PoolClient, name: Table) {
  // Keep bigint, numeric and microsecond timestamps as PostgreSQL text end to end.
  const order = tables[name] + (serial.has(name) || name === "user_teams" ? "" : ' COLLATE "C"');
  await db.query(
    "DECLARE backup_rows CURSOR FOR SELECT row_to_json(t)::text AS line FROM " + name + " t ORDER BY " + order,
  );
  for (;;) {
    const size = name === "source_tables" ? 1 : 32;
    const batch = await db.query<{ line: string }>("FETCH " + size + " FROM backup_rows");
    if (!batch.rows.length) break;
    for (const row of batch.rows) yield row.line;
  }
  await db.query("CLOSE backup_rows");
}

async function nextValue(db: PoolClient, name: Table) {
  const result = await db.query("SELECT (last_value + is_called::int)::text AS n FROM " + name + "_id_seq");
  return result.rows[0].n as string;
}

export async function advanceSequence(db: PoolClient, name: Table, floor = "1") {
  if (!serial.has(name) || !/^[1-9][0-9]*$/.test(floor)) fail("Invalid sequence");
  const high = await db.query("SELECT COALESCE(max(id), 0) + 1 AS n FROM " + name);
  const next = [BigInt(floor), BigInt(high.rows[0].n), BigInt(await nextValue(db, name))].reduce((a, b) =>
    a > b ? a : b,
  );
  // Unlike setval, RESTART participates in rollback (including migration previews).
  await db.query("ALTER SEQUENCE " + name + "_id_seq RESTART WITH " + next);
}

export async function exportTable(db: PoolClient, name: Table, dir: string) {
  const summary = await writeRows(rows(db, name), path.join(dir, pgFile(name)));
  return { ...summary, next: serial.has(name) ? await nextValue(db, name) : null };
}

export async function restoreTables(
  db: PoolClient,
  dir: string,
  entries: Record<
    string,
    {
      rows: number;
      content: string;
      next: string | null;
    }
  >,
) {
  for (const name of names) {
    if (name === "teams") continue;
    if ((await db.query("SELECT 1 FROM " + name + " LIMIT 1")).rows.length) fail("Target is not empty: " + name);
  }
  const teams = await db.query("SELECT key,name,parent_id,id FROM teams ORDER BY id");
  if (
    JSON.stringify(teams.rows.map((t) => [t.key, t.name, t.parent_id, t.id])) !==
    JSON.stringify([
      ["support", "Kundensupport", null, "1"],
      ["basic", "Team Basic", "1", "2"],
      ["technical", "Team Technical", "1", "3"],
    ])
  )
    fail("Target must contain only fresh seed teams");
  await db.query("DELETE FROM teams WHERE parent_id IS NOT NULL");
  await db.query("DELETE FROM teams");
  for (const name of names) {
    const meta = entries[pgFile(name)];
    let batch: string[] = [];
    let size = 0;
    async function flush() {
      if (!batch.length) return;
      await db.query("INSERT INTO " + name + " SELECT * FROM json_populate_recordset(NULL::" + name + ", $1::json)", [
        "[" + batch.join(",") + "]",
      ]);
      batch = [];
      size = 0;
    }
    for await (const line of readRows(path.join(dir, pgFile(name)))) {
      batch.push(line);
      size += line.length;
      // The self-referencing team hierarchy must be restored in one statement.
      if (name !== "teams" && (batch.length >= 500 || size >= 2_000_000)) await flush();
    }
    await flush();
    if (serial.has(name)) {
      if (!meta.next) fail("Missing sequence state");
      await advanceSequence(db, name, meta.next);
    }
    checkRows(meta, await writeRows(rows(db, name)));
  }
}
