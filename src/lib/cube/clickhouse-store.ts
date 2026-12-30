import "server-only";
import { createHash } from "node:crypto";
import { getConfig } from "@/lib/config";
import {
  createClickHouseClient,
  getClickHouseClient,
  getClickHouseRunner,
  isClickHouseConfigured,
} from "@/lib/db/clickhouse";
import type { CubeDefinition, DateFormat, SourceRow } from "./definition";
import { dateParseExpr, quoteColumn, quoteIdent, type TypedColumnsMap } from "./exec/clickhouse/compile";
import type { StoredClickHouseSource } from "./exec/source-schema";

/**
 * ClickHouse analytical table store (Medallion Bronze -> Silver architecture).
 *
 * - **Bronze (`analytics.src_<sourceId>`):**
 *   Immutable raw ingested rows (all columns `String` + `_row_ord UInt64`), written via
 *   streaming 25,000-row batches (`createClickHouseStreamWriter`) into a temporary staging
 *   table and swapped atomically via `EXCHANGE TABLES` / `RENAME TABLE` (zero reader downtime).
 *   Preserves all original columns untouched for re-mapping, drill-through, and auditability.
 *
 * - **Silver (`analytics.silver_<cubeId>`):**
 *   Per-cube typed `MergeTree` table materialized *inside* ClickHouse (`INSERT INTO ... SELECT
 *   FROM bronze` + `EXCHANGE TABLES` — zero Node.js RAM):
 *     * Uniquely mapped date columns     -> `Nullable(Date32)`
 *     * Uniquely mapped numeric measures -> `Nullable(Float64)`
 *     * Dimension & team columns         -> `LowCardinality(String)`
 *     * Partitioned by `toYear(coalesce(primary_date, toDate32('1970-01-01')))`
 *     * Ordered by `(team, primary_date, primary_dim, _row_ord)` with `allow_nullable_key = 1`
 *   External customer ClickHouse tables (`kind === "clickhouse"`) are queried directly without
 *   duplication.
 */

export type ClickHouseTarget = Pick<StoredClickHouseSource, "id" | "database" | "table" | "mode"> & {
  typedColumns?: TypedColumnsMap;
};

const INSERT_BATCH_SIZE = 25_000;

let databaseReady = false;
/** Maps `sourceId -> syncedStamp` (avoids re-checking Bronze on every query). */
const syncedStamps = new Map<string, string>();
/** In-flight Bronze sync mutex per sourceId so concurrent first requests don't race DDL. */
const inFlightSync = new Map<string, Promise<ClickHouseTarget>>();
/** Maps `cubeId -> silverStamp` (avoids re-checking Silver on every query). */
const silverStamps = new Map<string, { stamp: string; target: ClickHouseTarget }>();
/** In-flight Silver materialization mutex per cubeId. */
const inFlightSilver = new Map<string, Promise<ClickHouseTarget>>();

/** Derives a safe, deterministic ClickHouse Bronze table name (`src_<id>`). */
export function clickHouseTableForSource(sourceId: string): string {
  const clean = sourceId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 52);
  return `src_${clean || "table"}`;
}

/** Derives a safe, deterministic ClickHouse Silver table name (`silver_<cubeId>`). */
export function clickHouseSilverTableForCube(cubeId: string): string {
  const clean = cubeId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  return `silver_${clean || "cube"}`;
}

/** Ensures `CLICKHOUSE_DATABASE` exists (idempotent, once per process). */
export async function ensureClickHouseDatabase(): Promise<string> {
  const cfg = getConfig();
  const db = cfg.CLICKHOUSE_DATABASE;
  if (databaseReady) return db;
  if (!cfg.CLICKHOUSE_URL) return db;
  // Connect to `default` so bootstrapping a fresh `CLICKHOUSE_DATABASE` never fails with UNKNOWN_DATABASE.
  const bootstrap = createClickHouseClient({
    url: cfg.CLICKHOUSE_URL,
    database: "default",
    username: cfg.CLICKHOUSE_USER,
    password: cfg.CLICKHOUSE_PASSWORD,
    timeoutMs: cfg.CUBE_SQL_TIMEOUT_MS,
  });
  try {
    await bootstrap.command({ query: `CREATE DATABASE IF NOT EXISTS ${quoteIdent(db)}` });
  } finally {
    await bootstrap.close();
  }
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

/** Reads the `comment` metadata string of a ClickHouse table (null if table does not exist). */
async function clickHouseTableComment(database: string, table: string): Promise<string | null> {
  const runner = getClickHouseRunner();
  const rows = await runner.queryRows<{ exists?: number; comment?: string }>(
    `SELECT count() AS exists, any(comment) AS comment FROM system.tables WHERE database = {db:String} AND name = {tbl:String}`,
    { db: database, tbl: table },
  );
  if (!rows[0] || Number(rows[0].exists ?? 0) === 0) return null;
  return String(rows[0].comment ?? "");
}

/** Normalizes a JS `SourceRow` value into a clean UTF-8 string for ClickHouse Bronze String storage. */
function cellToString(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (v instanceof Date) return v.toISOString();
  return JSON.stringify(v);
}

export interface ClickHouseStreamWriter {
  extendColumns(extra: string[]): Promise<void>;
  /** Streams one batch of rows directly into the ClickHouse staging table (constant RAM). */
  writeBatch(rows: readonly SourceRow[]): Promise<void>;
  /** Atomically swaps staging into the live Bronze table (`EXCHANGE TABLES` / `RENAME TABLE`). */
  commit(): Promise<{ target: ClickHouseTarget; rowCount: number }>;
  /** Drops the staging table on failure. */
  abort(): Promise<void>;
}

/**
 * Opens a streaming writer for a ClickHouse Bronze table (`analytics.src_<sourceId>`).
 *
 * Unlike `replaceClickHouseSourceTable`, callers never need to buffer the entire
 * dataset in Node.js memory — batches from CSV streams, paginated REST APIs, Jira, or
 * MCP are inserted directly into the staging table and swapped atomically on `commit()`.
 */
export async function createClickHouseStreamWriter(
  sourceId: string,
  columns: readonly string[],
  options: { createOnly?: boolean } = {},
): Promise<ClickHouseStreamWriter> {
  const db = await ensureClickHouseDatabase();
  const table = clickHouseTableForSource(sourceId);
  const staging = `${table}__stg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const client = getClickHouseClient();

  const staged = [...columns];
  const colDefs = columns.map((c) => `${quoteColumn(c)} String`).join(",\n  ");
  const fqTarget = `${quoteIdent(db)}.${quoteIdent(table)}`;
  const fqStaging = `${quoteIdent(db)}.${quoteIdent(staging)}`;

  await client.command({
    query: `
      CREATE TABLE ${fqStaging} (
        _row_ord UInt64${colDefs ? `,\n  ${colDefs}` : ""}
      ) ENGINE = MergeTree()
      ORDER BY _row_ord
    `,
  });

  let rowOrd = 0;
  let closed = false;

  return {
    async extendColumns(extra: string[]) {
      if (closed) throw new Error("ClickHouseStreamWriter is already closed.");
      if (!extra.length) return;
      const add = extra.map(c => "ADD COLUMN " + quoteColumn(c) + " String").join(", ");
      await client.command({ query: "ALTER TABLE " + fqStaging + " " + add });
      staged.push(...extra);
    },
    async writeBatch(rows: readonly SourceRow[]): Promise<void> {
      if (closed) throw new Error("ClickHouseStreamWriter is already closed.");
      if (rows.length === 0) return;

      for (let offset = 0; offset < rows.length; offset += INSERT_BATCH_SIZE) {
        const end = Math.min(rows.length, offset + INSERT_BATCH_SIZE);
        const batch: Record<string, string | number>[] = [];
        for (let i = offset; i < end; i++) {
          const src = rows[i] ?? {};
          const rec: Record<string, string | number> = { _row_ord: rowOrd++ };
          for (const c of staged) {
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
    },

    async commit(): Promise<{ target: ClickHouseTarget; rowCount: number }> {
      if (closed) throw new Error("ClickHouseStreamWriter is already closed.");
      closed = true;
      try {
        const existing = await clickHouseTableRowCount(db, table);
        if (existing !== null && !options.createOnly) {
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
      invalidateClickHouseSilverCache();
      console.info(
        JSON.stringify({
          event: "clickhouse.source.synced",
          sourceId,
          database: db,
          table,
          rows: rowOrd,
          columns: staged.length,
        }),
      );
      return {
        target: { id: sourceId, database: db, table, mode: "mergeTree" },
        rowCount: rowOrd,
      };
    },

    async abort(): Promise<void> {
      if (closed) return;
      closed = true;
      await client.command({ query: `DROP TABLE IF EXISTS ${fqStaging}` }).catch(() => undefined);
    },
  };
}

/**
 * Atomically replaces a source's ClickHouse Bronze table with `columns` + `rows`.
 * Delegates to `createClickHouseStreamWriter` for batched insert + atomic table swap.
 */
export async function replaceClickHouseSourceTable(
  sourceId: string,
  columns: readonly string[],
  rows: readonly SourceRow[],
): Promise<ClickHouseTarget> {
  const writer = await createClickHouseStreamWriter(sourceId, columns);
  try {
    await writer.writeBatch(rows);
    const { target } = await writer.commit();
    return target;
  } catch (err) {
    await writer.abort();
    throw err;
  }
}

// ── Silver Layer (Typed, Partitioned, Primary-Key-Indexed Per-Cube Tables) ────

export interface SilverSchemaPlan {
  typedColumns: Record<string, "date32" | "float64" | "lowCardinality">;
  ddlColumns: string[];
  selectExprs: string[];
  partitionBySql: string | null;
  orderByCols: string[];
  fingerprint: string;
}

/**
 * Computes the typed ClickHouse Silver schema for a `CubeDefinition` over a Bronze
 * source column list.
 *
 * Rules preserving 100% query parity:
 *   - A column is promoted to `Nullable(Date32)` only when ALL mappings referencing it are
 *     `role === "date"` with the same `dateFormat`, and it is not referenced by `def.rowFilter`.
 *   - A column is promoted to `Nullable(Float64)` only when ALL mappings referencing it are
 *     numeric `role === "measure"` (`aggregate !== "distinctCount"`), and not in `def.rowFilter`.
 *   - A column is promoted to `LowCardinality(String)` when referenced by `role === "team"` or
 *     `role === "dimension"` (and never as date/measure).
 *   - All remaining Bronze columns are preserved verbatim as `String`.
 */
export function computeSilverSchema(
  def: CubeDefinition,
  sourceColumns: readonly string[],
): SilverSchemaPlan {
  const typedColumns: Record<string, "date32" | "float64" | "lowCardinality"> = {};
  const ddlColumns: string[] = ["_row_ord UInt64"];
  const selectExprs: string[] = ["_row_ord"];

  const mappingsByCol = new Map<string, CubeDefinition["columns"]>();
  for (const m of def.columns) {
    if (m.role === "ignore") continue;
    const list = mappingsByCol.get(m.column) ?? [];
    list.push(m);
    mappingsByCol.set(m.column, list);
  }

  const rowFilterCol = def.rowFilter?.column;
  let teamCol: string | null = null;
  let primaryDateCol: string | null = null;
  let primaryDimCol: string | null = null;

  for (const col of sourceColumns) {
    const q = quoteColumn(col);
    const maps = mappingsByCol.get(col) ?? [];
    const inRowFilter = col === rowFilterCol;

    const allDates =
      !inRowFilter &&
      maps.length > 0 &&
      maps.every((m) => m.role === "date") &&
      new Set(maps.map((m) => m.dateFormat ?? "ymd")).size === 1;

    const allNumericMeasures =
      !inRowFilter &&
      maps.length > 0 &&
      maps.every((m) => m.role === "measure" && (m.aggregate ?? "sum") !== "distinctCount");

    const allLowCard =
      maps.length > 0 &&
      maps.every((m) => m.role === "team" || m.role === "dimension");

    if (allDates) {
      const fmt = maps[0]!.dateFormat as DateFormat | undefined;
      typedColumns[col] = "date32";
      ddlColumns.push(`${q} Nullable(Date32)`);
      selectExprs.push(`${dateParseExpr(col, fmt)} AS ${q}`);
      if (!primaryDateCol) primaryDateCol = col;
    } else if (allNumericMeasures) {
      typedColumns[col] = "float64";
      ddlColumns.push(`${q} Nullable(Float64)`);
      selectExprs.push(`toFloat64OrNull(nullIf(trimBoth(toString(${q})), '')) AS ${q}`);
    } else if (allLowCard) {
      typedColumns[col] = "lowCardinality";
      ddlColumns.push(`${q} LowCardinality(String)`);
      selectExprs.push(`toLowCardinality(toString(${q})) AS ${q}`);
      if (maps.some((m) => m.role === "team") && !teamCol) teamCol = col;
      else if (!primaryDimCol) primaryDimCol = col;
    } else {
      ddlColumns.push(`${q} String`);
      selectExprs.push(`toString(${q}) AS ${q}`);
    }
  }

  const orderByCols: string[] = [];
  if (teamCol) orderByCols.push(quoteColumn(teamCol));
  if (primaryDateCol) orderByCols.push(quoteColumn(primaryDateCol));
  if (primaryDimCol && primaryDimCol !== teamCol) orderByCols.push(quoteColumn(primaryDimCol));
  orderByCols.push("_row_ord");

  const partitionBySql = primaryDateCol
    ? `toYear(coalesce(${quoteColumn(primaryDateCol)}, toDate32('1970-01-01')))`
    : null;

  const fingerprint = createHash("sha1")
    .update(JSON.stringify({ ddlColumns, selectExprs, partitionBySql, orderByCols }))
    .digest("hex")
    .slice(0, 12);

  return {
    typedColumns,
    ddlColumns,
    selectExprs,
    partitionBySql,
    orderByCols,
    fingerprint,
  };
}

/**
 * Materializes a typed ClickHouse Silver table (`analytics.silver_<cubeId>`) entirely
 * inside ClickHouse (`INSERT INTO ... SELECT FROM bronze` + atomic `EXCHANGE TABLES`).
 * Zero rows pass through Node.js RAM.
 */
export async function materializeClickHouseSilverTable(opts: {
  def: CubeDefinition;
  bronzeTarget: ClickHouseTarget;
  sourceColumns: readonly string[];
  bronzeStamp: string;
}): Promise<ClickHouseTarget> {
  const db = await ensureClickHouseDatabase();
  const plan = computeSilverSchema(opts.def, opts.sourceColumns);
  const table = clickHouseSilverTableForCube(opts.def.id);
  const staging = `${table}__stg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const client = getClickHouseClient();

  const fqBronze = opts.bronzeTarget.database
    ? `${quoteIdent(opts.bronzeTarget.database)}.${quoteIdent(opts.bronzeTarget.table)}`
    : quoteIdent(opts.bronzeTarget.table);
  const fqTarget = `${quoteIdent(db)}.${quoteIdent(table)}`;
  const fqStaging = `${quoteIdent(db)}.${quoteIdent(staging)}`;
  const stamp = `${opts.bronzeStamp}|${plan.fingerprint}`;
  const safeComment = `silver:${stamp}`.replace(/'/g, "");

  const partitionClause = plan.partitionBySql ? `PARTITION BY ${plan.partitionBySql}\n      ` : "";

  await client.command({
    query: `
      CREATE TABLE ${fqStaging} (
        ${plan.ddlColumns.join(",\n        ")}
      ) ENGINE = MergeTree()
      ${partitionClause}ORDER BY (${plan.orderByCols.join(", ")})
      SETTINGS allow_nullable_key = 1
      COMMENT '${safeComment}'
    `,
  });

  try {
    await client.command({
      query: `
        INSERT INTO ${fqStaging}
        SELECT ${plan.selectExprs.join(", ")}
        FROM ${fqBronze}
      `,
    });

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

  const target: ClickHouseTarget = {
    id: opts.def.id,
    database: db,
    table,
    mode: "mergeTree",
    typedColumns: plan.typedColumns,
  };
  silverStamps.set(opts.def.id, { stamp, target });

  console.info(
    JSON.stringify({
      event: "clickhouse.silver.materialized",
      cubeId: opts.def.id,
      database: db,
      table,
      typedColumnCount: Object.keys(plan.typedColumns).length,
      partitioned: Boolean(plan.partitionBySql),
      orderBy: plan.orderByCols,
    }),
  );
  return target;
}

/**
 * Ensures the typed Silver table for `def` is materialized and current.
 * - For external native `clickhouse` sources (`isExternalClickHouse: true`), returns the
 *   source table directly without duplicating data.
 * - Checks in-process cache first, then ClickHouse table `COMMENT` (persists across
 *   restarts and replicas), and materializes in-ClickHouse only when Bronze or mapping changed.
 */
export async function ensureClickHouseSilverTable(opts: {
  def: CubeDefinition;
  bronzeTarget: ClickHouseTarget;
  sourceColumns: readonly string[];
  bronzeStamp: string;
  isExternalClickHouse?: boolean;
}): Promise<ClickHouseTarget> {
  if (opts.isExternalClickHouse || opts.sourceColumns.length === 0) {
    return opts.bronzeTarget;
  }

  const plan = computeSilverSchema(opts.def, opts.sourceColumns);
  const stamp = `${opts.bronzeStamp}|${plan.fingerprint}`;

  const cached = silverStamps.get(opts.def.id);
  if (cached && cached.stamp === stamp) return cached.target;

  const pending = inFlightSilver.get(opts.def.id);
  if (pending) return pending;

  const task = (async (): Promise<ClickHouseTarget> => {
    const db = await ensureClickHouseDatabase();
    const table = clickHouseSilverTableForCube(opts.def.id);
    const existingComment = await clickHouseTableComment(db, table);
    const expectedComment = `silver:${stamp}`.replace(/'/g, "");

    if (existingComment === expectedComment) {
      const target: ClickHouseTarget = {
        id: opts.def.id,
        database: db,
        table,
        mode: "mergeTree",
        typedColumns: plan.typedColumns,
      };
      silverStamps.set(opts.def.id, { stamp, target });
      return target;
    }

    return materializeClickHouseSilverTable(opts);
  })();

  inFlightSilver.set(opts.def.id, task);
  try {
    return await task;
  } finally {
    inFlightSilver.delete(opts.def.id);
  }
}

/** Clears cached Silver table stamps (all cubes or one specific cube). */
export function invalidateClickHouseSilverCache(cubeId?: string): void {
  if (cubeId) silverStamps.delete(cubeId);
  else silverStamps.clear();
}

/** Drops a managed ClickHouse Silver table when a cube is deleted. */
export async function dropClickHouseSilverTable(cubeId: string): Promise<void> {
  silverStamps.delete(cubeId);
  if (!isClickHouseConfigured()) return;
  const db = await ensureClickHouseDatabase();
  const table = clickHouseSilverTableForCube(cubeId);
  const client = getClickHouseClient();
  await client.command({ query: `DROP TABLE IF EXISTS ${quoteIdent(db)}.${quoteIdent(table)}` });
}

/**
 * Ensures the ClickHouse Bronze table for `sourceId` exists and is up to date with `stamp`.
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

/** Empties all rows of a managed ClickHouse Bronze table (preserving its schema). */
export async function truncateClickHouseSourceTable(sourceId: string): Promise<void> {
  if (!isClickHouseConfigured()) return;
  const db = await ensureClickHouseDatabase();
  const table = clickHouseTableForSource(sourceId);
  const client = getClickHouseClient();
  await client.command({ query: `TRUNCATE TABLE IF EXISTS ${quoteIdent(db)}.${quoteIdent(table)}` });
  syncedStamps.delete(sourceId);
  invalidateClickHouseSilverCache();
}

/** Drops a managed ClickHouse Bronze table when its unshared cube is deleted. */
export async function dropClickHouseSourceTable(sourceId: string): Promise<void> {
  if (!isClickHouseConfigured()) return;
  const db = await ensureClickHouseDatabase();
  const table = clickHouseTableForSource(sourceId);
  const client = getClickHouseClient();
  await client.command({ query: `DROP TABLE IF EXISTS ${quoteIdent(db)}.${quoteIdent(table)}` });
  syncedStamps.delete(sourceId);
  invalidateClickHouseSilverCache();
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
