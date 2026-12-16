/**
 * Syncs all existing cockpit source tables (built-in `beispiel-tickets` + all
 * stored CSV/API sources under `DATA_MODEL_DIR/sources`) into ClickHouse tables
 * (`analytics.src_<id>`) and updates JSON metadata to point at ClickHouse.
 *
 * Usage:
 *   npm run ch:sync
 */

import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { loadEnvConfig } from "@next/env";
import { writeFileAtomic } from "../src/lib/atomic-write";
import { SAMPLE_COLUMNS, SAMPLE_SOURCE, sampleRows } from "../src/lib/cube/dataset";
import { quoteColumn, quoteIdent } from "../src/lib/cube/exec/clickhouse/compile";
import { createClickHouseClient } from "../src/lib/db/clickhouse";

loadEnvConfig(process.cwd());

function tableForSource(sourceId: string): string {
  const clean = sourceId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 52);
  return `src_${clean || "table"}`;
}

function cellToString(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return JSON.stringify(v);
}

async function syncTable(
  client: ReturnType<typeof createClickHouseClient>,
  db: string,
  sourceId: string,
  columns: readonly string[],
  rows: readonly Record<string, unknown>[],
): Promise<{ table: string; rows: number }> {
  const table = tableForSource(sourceId);
  const staging = `${table}__stg_${Date.now().toString(36)}`;
  const fqTarget = `${quoteIdent(db)}.${quoteIdent(table)}`;
  const fqStaging = `${quoteIdent(db)}.${quoteIdent(staging)}`;
  const colDefs = columns.map((c) => `${quoteColumn(c)} String`).join(",\n  ");

  await client.command({
    query: `CREATE TABLE ${fqStaging} (_row_ord UInt64, ${colDefs}) ENGINE = MergeTree() ORDER BY _row_ord`,
  });

  try {
    const batchSize = 25_000;
    for (let offset = 0; offset < rows.length; offset += batchSize) {
      const end = Math.min(rows.length, offset + batchSize);
      const batch: Record<string, string | number>[] = [];
      for (let i = offset; i < end; i++) {
        const src = rows[i] ?? {};
        const rec: Record<string, string | number> = { _row_ord: i };
        for (const c of columns) rec[c] = cellToString(src[c]);
        batch.push(rec);
      }
      await client.insert({ table: `${db}.${staging}`, values: batch, format: "JSONEachRow" });
    }
    const existsRes = await client.query({
      query: `SELECT count() AS c FROM system.tables WHERE database = {db:String} AND name = {tbl:String}`,
      query_params: { db, tbl: table },
      format: "JSONEachRow",
    });
    const existsRows = (await existsRes.json<{ c: string | number }>()) as { c: string | number }[];
    if (Number(existsRows[0]?.c ?? 0) > 0) {
      await client.command({ query: `EXCHANGE TABLES ${fqTarget} AND ${fqStaging}` });
      await client.command({ query: `DROP TABLE IF EXISTS ${fqStaging}` });
    } else {
      await client.command({ query: `RENAME TABLE ${fqStaging} TO ${fqTarget}` });
    }
  } catch (err) {
    await client.command({ query: `DROP TABLE IF EXISTS ${fqStaging}` }).catch(() => undefined);
    throw err;
  }
  return { table, rows: rows.length };
}

async function main(): Promise<void> {
  const url = process.env.CLICKHOUSE_URL || "http://localhost:8123";
  const db = process.env.CLICKHOUSE_DATABASE || "analytics";
  const username = process.env.CLICKHOUSE_USER || "cockpit";
  const password = process.env.CLICKHOUSE_PASSWORD ?? "cockpit";
  const dataModelDir = process.env.DATA_MODEL_DIR || "./data/data-model";

  const client = createClickHouseClient({ url, database: "default", username, password, timeoutMs: 60_000 });
  try {
    await client.command({ query: `CREATE DATABASE IF NOT EXISTS ${quoteIdent(db)}` });

    // 1. Built-in sample ticket table (`beispiel-tickets`)
    const sRows = sampleRows();
    const sampleSynced = await syncTable(client, db, SAMPLE_SOURCE.id, SAMPLE_COLUMNS, sRows);
    console.log(`Synced built-in source "${SAMPLE_SOURCE.id}" -> ${db}.${sampleSynced.table} (${sampleSynced.rows} rows)`);

    // 2. All stored JSON sources (`data/data-model/sources/*.json`)
    const sourcesDir = path.resolve(process.cwd(), dataModelDir, "sources");
    const files = (await readdir(sourcesDir).catch(() => [] as string[])).filter((f) => f.endsWith(".json")).sort();
    for (const file of files) {
      const fullPath = path.join(sourcesDir, file);
      const raw = JSON.parse((await readFile(fullPath, "utf8")).replace(/^\uFEFF/, "")) as Record<string, unknown>;
      const id = typeof raw.id === "string" ? raw.id : file.slice(0, -5);
      const columns = Array.isArray(raw.columns) ? (raw.columns as string[]) : [];
      const rows = Array.isArray(raw.rows) ? (raw.rows as Record<string, unknown>[]) : [];
      if (columns.length === 0) continue;
      if (rows.length === 0 && raw.clickhouse) {
        console.log(`Skipped "${id}" (already synced to ClickHouse, rowCount=${String(raw.rowCount ?? 0)})`);
        continue;
      }
      const res = await syncTable(client, db, id, columns, rows);
      // Store lightweight ClickHouse pointer + rowCount in JSON (rows now live in ClickHouse)
      const updated = {
        ...raw,
        rows: [],
        rowCount: res.rows,
        clickhouse: { database: db, table: res.table, mode: "mergeTree" },
      };
      await writeFileAtomic(fullPath, JSON.stringify(updated));
      console.log(`Migrated source "${id}" -> ${db}.${res.table} (${res.rows} rows)`);
    }
    console.log("ClickHouse source sync complete.");
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
