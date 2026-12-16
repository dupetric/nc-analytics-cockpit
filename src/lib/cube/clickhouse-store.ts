import "server-only";
import { getConfig } from "@/lib/config";
import { getClickHouseClient, getClickHouseRunner, isClickHouseConfigured } from "@/lib/db/clickhouse";
import type { SourceRow } from "./definition";
import { quoteColumn, quoteIdent } from "./exec/clickhouse/compile";
import type { StoredClickHouseSource } from "./exec/source-schema";

/**
 * ClickHouse analytical table store (Spec v2.0 — complete ClickHouse storage & auto-migration).
 *
 * Every source table in the cockpit (`sample`, `csv`, `api`, or native `clickhouse`)
 * maps to a ClickHouse MergeTree table inside `CLICKHOUSE_DATABASE` (default `analytics`):
 *   - Direct ClickHouse sources use their explicit `(database, table, mode)`.
 *   - Built-in `beispiel-tickets`, uploaded CSVs, and API sources live in
 *     `analytics.src_<sanitized_source_id>` and are populated/swapped atomically
 *     via staging table + `EXCHANGE TABLES` / `RENAME TABLE` (zero reader downtime).
 *
 * Existing JSON-backed sources are auto-synced to ClickHouse on first access and
 * memoized per `(sourceId, stamp)` so subsequent queries pay zero sync overhead.
 */

export type ClickHouseTarget = Pick<StoredClickHouseSource, "id" | "database" | "table" | "mode">;

const INSERT_BATCH_SIZE = 25_000;

let databaseReady = false;
/** Maps `sourceId -> syncedStamp` (avoids re-checking ClickHouse on every query). */
const syncedStamps = new Map<string, string>();
/** In-flight sync mutex per sourceId so concurrent first requests don't race DDL. */
const inFlightSync = new Map<string, Promise<ClickHouseTarget>>();

/** Derives a safe, deterministic ClickHouse table name (`src_<id>`) for any cockpit source id. */
export function clickHouseTableForSource(sourceId: string): string {
  const clean = sourceId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 52);
  return `src_${clean || "table"}`;
}

/** Ensures `CLICKHOUSE_DATABASE` exists (idempotent, once per process). */
export async function ensureClickHouseDatabase(): Promise<string> {
  const db = getConfig().CLICKHOUSE_DATABASE;
  if (databaseReady) return db;
  const client = getClickHouseClient();
  await client.command({ query: `CREATE DATABASE IF NOT EXISTS ${quoteIdent(db)}` });
  databaseReady = true;
  return db;
}

/** Checks whether a ClickHouse table exists and returns its current row count (or null if missing). */
export async function clickHouseTableRowCount(database: string, table: string): Promise<number | null> {
  const runner = getClickHouseRunner();
  const rows = await runner.queryRows<{ exists?: number; total_rows?: string | number | null }>(
    `SELECT count() AS exists, any(total_rows) AS total_rows FROM system.tables WHERE database = {db:String} AND name = {tbl:String}`,
    { db: database, tbl: table },
  );
  if (!rows[0] || Number(rows[0].exists ?? 0) === 0) return null;
  const countRows = await runner.queryRows<{ c?: string | number }>(
    `SELECT count() AS c FROM ${quoteIdent(database)}.${quoteIdent(table)}`,
    {},
  );
  return Number(countRows[0]?.c ?? 0);
}

/** Normalizes a JS `SourceRow` value into a clean UTF-8 string for ClickHouse String storage. */
function cellToString(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (v instanceof Date) return v.toISOString();
  return JSON.stringify(v);
}

/**
 * Atomically replaces a source's ClickHouse table with `columns` + `rows`.
 * Writes into a temporary staging table in batches of 25,000 rows, then swaps
 * atomically via `EXCHANGE TABLES` (or `RENAME TABLE` on first creation) so
 * concurrent readers never see empty or partial data.
 */
export async function replaceClickHouseSourceTable(
  sourceId: string,
  columns: readonly string[],
  rows: readonly SourceRow[],
): Promise<ClickHouseTarget> {
  const db = await ensureClickHouseDatabase();
  const table = clickHouseTableForSource(sourceId);
  const staging = `${table}__stg_${Date.now().toString(36)}`;
  const client = getClickHouseClient();

  const colDefs = columns.map((c) => `${quoteColumn(c)} String`).join(",\n  ");
  const fqTarget = `${quoteIdent(db)}.${quoteIdent(table)}`;
  const fqStaging = `${quoteIdent(db)}.${quoteIdent(staging)}`;

  await client.command({
    query: `
      CREATE TABLE ${fqStaging} (
        _row_ord UInt64,
        ${colDefs}
      ) ENGINE = MergeTree()
      ORDER BY _row_ord
    `,
  });

  try {
    for (let offset = 0; offset < rows.length; offset += INSERT_BATCH_SIZE) {
      const end = Math.min(rows.length, offset + INSERT_BATCH_SIZE);
      const batch: Record<string, string | number>[] = [];
      for (let i = offset; i < end; i++) {
        const src = rows[i] ?? {};
        const rec: Record<string, string | number> = { _row_ord: i };
        for (const c of columns) {
          rec[c] = cellToString(src[c]);
        }
        batch.push(rec);
      }
      await client.insert({
        table: `${db}.${staging}`,
        values: batch,
        format: "JSONEachRow",
      });
    }

    const existing = await clickHouseTableRowCount(db, table);
    if (existing !== null) {
      await client.command({ query: `EXCHANGE TABLES ${fqTarget} AND ${fqStaging}` });
      await client.command({ query: `DROP TABLE IF EXISTS ${fqStaging}` });
    } else {
      await client.command({ query: `RENAME TABLE ${fqStaging} TO ${fqTarget}` });
    }
  } catch (err) {
    await client.command({ query: `DROP TABLE IF EXISTS ${fqStaging}` }).catch(() => undefined);
    throw err;
  }

  syncedStamps.delete(sourceId);
  console.info(
    JSON.stringify({
      event: "clickhouse.source.synced",
      sourceId,
      database: db,
      table,
      rows: rows.length,
      columns: columns.length,
    }),
  );
  return { id: sourceId, database: db, table, mode: "mergeTree" };
}

/**
 * Ensures the ClickHouse table for `sourceId` exists and is up to date with `stamp`.
 * - For native `clickhouse` sources, returns their configured target immediately.
 * - For `sample`, `csv`, and `api` sources, checks the in-process stamp cache first;
 *   if missing in ClickHouse (e.g. first startup or legacy JSON source migration),
 *   populates the table atomically from `loadRows()`.
 */
export async function ensureClickHouseSource(opts: {
  sourceId: string;
  columns: readonly string[];
  rowCount: number;
  stamp: string;
  explicitTarget?: { database?: string; table: string; mode: "mergeTree" | "replacing" };
  loadRows: () => Promise<readonly SourceRow[]> | readonly SourceRow[];
}): Promise<ClickHouseTarget> {
  const db = await ensureClickHouseDatabase();
  if (opts.explicitTarget) {
    const targetDb = opts.explicitTarget.database ?? db;
    // If an explicit ClickHouse table is already stored (e.g. from CSV/API saved into CH),
    // verify it exists; if missing and legacy rows exist, re-populate.
    if (syncedStamps.get(opts.sourceId) === opts.stamp) {
      return {
        id: opts.sourceId,
        database: targetDb,
        table: opts.explicitTarget.table,
        mode: opts.explicitTarget.mode,
      };
    }
    const existingCount = await clickHouseTableRowCount(targetDb, opts.explicitTarget.table);
    if (existingCount !== null) {
      syncedStamps.set(opts.sourceId, opts.stamp);
      return {
        id: opts.sourceId,
        database: targetDb,
        table: opts.explicitTarget.table,
        mode: opts.explicitTarget.mode,
      };
    }
    // Table does not exist yet — fall through if rows are available to bootstrap it.
  }

  const table = clickHouseTableForSource(opts.sourceId);
  if (syncedStamps.get(opts.sourceId) === opts.stamp) {
    return { id: opts.sourceId, database: db, table, mode: "mergeTree" };
  }

  const pending = inFlightSync.get(opts.sourceId);
  if (pending) return pending;

  const task = (async (): Promise<ClickHouseTarget> => {
    const existingCount = await clickHouseTableRowCount(db, table);
    if (existingCount !== null && existingCount === opts.rowCount) {
      syncedStamps.set(opts.sourceId, opts.stamp);
      return { id: opts.sourceId, database: db, table, mode: "mergeTree" };
    }
    const rows = await opts.loadRows();
    if (rows.length === 0 && existingCount !== null) {
      // Source rows live solely in ClickHouse (no JSON copy on disk)
      syncedStamps.set(opts.sourceId, opts.stamp);
      return { id: opts.sourceId, database: db, table, mode: "mergeTree" };
    }
    const target = await replaceClickHouseSourceTable(opts.sourceId, opts.columns, rows);
    syncedStamps.set(opts.sourceId, opts.stamp);
    return target;
  })();

  inFlightSync.set(opts.sourceId, task);
  try {
    return await task;
  } finally {
    inFlightSync.delete(opts.sourceId);
  }
}

/** Empties all rows of a managed ClickHouse source table (preserving its schema). */
export async function truncateClickHouseSourceTable(sourceId: string): Promise<void> {
  if (!isClickHouseConfigured()) return;
  const db = await ensureClickHouseDatabase();
  const table = clickHouseTableForSource(sourceId);
  const client = getClickHouseClient();
  await client.command({ query: `TRUNCATE TABLE IF EXISTS ${quoteIdent(db)}.${quoteIdent(table)}` });
  syncedStamps.delete(sourceId);
}

/** Drops a managed ClickHouse source table when its unshared cube is deleted. */
export async function dropClickHouseSourceTable(sourceId: string): Promise<void> {
  if (!isClickHouseConfigured()) return;
  const db = await ensureClickHouseDatabase();
  const table = clickHouseTableForSource(sourceId);
  const client = getClickHouseClient();
  await client.command({ query: `DROP TABLE IF EXISTS ${quoteIdent(db)}.${quoteIdent(table)}` });
  syncedStamps.delete(sourceId);
}

/** Fetches the first `limit` rows of a ClickHouse source table for `/data/[id]` preview. */
export async function previewClickHouseRows(
  target: ClickHouseTarget,
  columns: readonly string[],
  limit = 8,
): Promise<SourceRow[]> {
  const runner = getClickHouseRunner();
  const fq = target.database
    ? `${quoteIdent(target.database)}.${quoteIdent(target.table)}`
    : quoteIdent(target.table);
  const finalMod = target.mode === "replacing" ? " FINAL" : "";
  const selectCols = columns.map((c) => quoteColumn(c)).join(", ");
  const rows = await runner.queryRows<Record<string, unknown>>(
    `SELECT ${selectCols} FROM ${fq}${finalMod} LIMIT ${Math.max(1, Math.min(limit, 100))}`,
    {},
  );
  return rows;
}

/** Pings ClickHouse HTTP `/ping` and returns live health status (never throws). */
export async function checkClickHouseHealth(): Promise<
  | { configured: false; reachable: false }
  | { configured: true; reachable: true; database: string }
  | { configured: true; reachable: false; database: string; error: string }
> {
  if (!isClickHouseConfigured()) return { configured: false, reachable: false };
  const cfg = getConfig();
  const url = cfg.CLICKHOUSE_URL!.replace(/\/+$/, "");
  try {
    const res = await fetch(`${url}/ping`, { signal: AbortSignal.timeout(1_500) });
    if (res.ok) return { configured: true, reachable: true, database: cfg.CLICKHOUSE_DATABASE };
    return { configured: true, reachable: false, database: cfg.CLICKHOUSE_DATABASE, error: `HTTP ${res.status}` };
  } catch (err) {
    return {
      configured: true,
      reachable: false,
      database: cfg.CLICKHOUSE_DATABASE,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
