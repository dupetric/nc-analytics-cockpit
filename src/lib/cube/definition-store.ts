import "server-only";
import { mkdir, readdir, readFile, stat, unlink } from "node:fs/promises";
import { writeFileAtomic } from "@/lib/atomic-write";
import path from "node:path";
import { z } from "zod";
import { getConfig } from "@/lib/config";
import { isClickHouseConfigured } from "@/lib/db/clickhouse";
import { getPool, isDatabaseConfigured, query } from "@/lib/db/pool";
import { decryptConnection, encryptConnection } from "@/lib/source-secrets";
import { listSources, updateSource } from "@/lib/sources";
import type { McpToolTraceEntry, SchemaDriftPolicy, SourceConnection } from "@/lib/source-types";
import { evaluateSchemaDrift, normalizeSchemaDriftPolicy } from "@/lib/sync/drift";
import { BUILTIN_DEFINITIONS, isBuiltinCube } from "./builtin";
import {
  createClickHouseStreamWriter,
  dropClickHouseSilverTable,
  dropClickHouseSourceTable,
  invalidateClickHouseSilverCache,
  replaceClickHouseSourceTable,
  truncateClickHouseSourceTable,
  type ClickHouseStreamWriter,
  type ClickHouseTarget,
} from "./clickhouse-store";
import { streamCsv } from "./csv-stream";
import { registerCubes } from "./cubes";
import { SAMPLE_COLUMNS, SAMPLE_SOURCE, SAMPLE_TODAY, sampleRows } from "./dataset";
import { cubeDefinitionSchema, cubeFromDefinition, type CubeDefinition, type SourceRow } from "./definition";
import { fetchSourceData } from "./source-fetch";
import {
  CLICKHOUSE_IDENTIFIER_RE,
  storedClickHouseSourceSchema,
  validateClickHouseSource,
  type SourceKind,
  type StoredClickHouseSource,
} from "./exec/source-schema";

export {
  CLICKHOUSE_IDENTIFIER_RE,
  storedClickHouseSourceSchema,
  validateClickHouseSource,
  type SourceKind,
  type StoredClickHouseSource,
};

/**
 * Storage of the data model: source tables and cube definitions.
 *
 * - Operational metadata (cube definitions & source descriptors) lives in
 *   PostgreSQL (`cube_definitions`, `source_tables` — Migration 0006) when
 *   `DATABASE_URL` is configured, with seamless atomic JSON fallback in
 *   `DATA_MODEL_DIR/{sources,cubes}` for zero-config local development.
 * - Analytical fact data lives in ClickHouse Bronze (`src_<id>`) & typed Silver
 *   (`silver_<cubeId>`) tables when `CLICKHOUSE_URL` is configured; CSV/API
 *   ingestion streams directly in 25k-row batches with constant Node.js RAM.
 */

export type SourceInfo = {
  id: string;
  label: string;
  kind: SourceKind;
  description: string;
  columns: string[];
  rowCount: number;
  /** ISO time of the data: upload time, the fixed end of the sample data, or the last API/ClickHouse refresh. */
  asOf: string;
  /** The admin who uploaded the CSV / last loaded the API source. */
  uploadedBy?: string;
  /** Only for kind "api": the endpoint URL. */
  url?: string;
  /** Only for kind "clickhouse": validated ClickHouse target table metadata (Spec v2.0). */
  clickhouse?: {
    database?: string;
    table: string;
    mode: "mergeTree" | "replacing";
  };
};

const clickhouseRefSchema = z
  .object({
    database: z.string().regex(CLICKHOUSE_IDENTIFIER_RE).optional(),
    table: z.string().regex(CLICKHOUSE_IDENTIFIER_RE),
    mode: z.enum(["mergeTree", "replacing"]).default("mergeTree"),
  })
  .optional();

export const storedSourceSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]{1,60}$/),
  label: z.string().min(1).max(80),
  columns: z.array(z.string().min(1).max(120)).min(1).max(160),
  rows: z.array(z.record(z.unknown())).max(50_000),
  /** Authoritative row count when rows are stored in ClickHouse (`rows: []` in JSON). */
  rowCount: z.number().int().nonnegative().optional(),
  clickhouse: clickhouseRefSchema,
  uploadedAt: z.string(),
  uploadedBy: z.string().max(120).optional(),
});
type StoredSource = z.infer<typeof storedSourceSchema>;

/**
 * The connection of an API source, validated the same way the fetcher
 * understands it (`source-fetch.ts`). Extra fields stay (passthrough) so a
 * connection saved by a newer version remains readable.
 */
export const sourceConnectionSchema = z
  .object({
    baseUrl: z.string().optional(),
    token: z.string().optional(),
    username: z.string().optional(),
    password: z.string().optional(),
    url: z.string().optional(),
    method: z.enum(["GET", "POST"]).optional(),
    format: z.enum(["json", "csv"]).optional(),
    dataPath: z.string().max(200).optional(),
    auth: z
      .object({
        type: z.enum(["none", "apikey", "bearer", "basic", "oauth2"]),
        headerName: z.string().max(120).optional(),
        paramName: z.string().max(120).optional(),
        apiKey: z.string().max(500).optional(),
        username: z.string().max(200).optional(),
        password: z.string().max(500).optional(),
        tokenUrl: z.string().max(500).optional(),
        clientId: z.string().max(200).optional(),
        clientSecret: z.string().max(500).optional(),
      })
      .optional(),
    headers: z.array(z.object({ name: z.string().max(120), value: z.string().max(500) })).max(20).optional(),
    params: z.array(z.object({ name: z.string().max(120), value: z.string().max(500) })).max(50).optional(),
    body: z.string().max(10_000).optional(),
    pagination: z
      .object({
        mode: z.enum(["none", "page", "offset", "nexturl", "cursor"]),
        param: z.string().max(120).optional(),
        offsetParam: z.string().max(120).optional(),
        limitParam: z.string().max(120).optional(),
        limit: z.number().int().positive().max(10_000).optional(),
        path: z.string().max(200).optional(),
      })
      .optional(),
    timeoutMs: z.number().int().positive().max(300_000).optional(),
    csv: z.object({ delimiter: z.string().max(2).optional(), quote: z.string().max(2).optional(), header: z.boolean().optional() }).optional(),
    excel: z.object({ sheet: z.string().max(120).optional(), header: z.boolean().optional() }).optional(),
    jira: z
      .object({
        jql: z.string().max(2_000).optional(),
        fields: z.string().max(1_000).optional(),
        maxResults: z.number().int().min(1).max(100).optional(),
        apiVersion: z.enum(["3", "2"]).optional(),
      })
      .optional(),
    sql: z.string().max(65_536).optional(),
    db: z
      .object({
        dialect: z.enum(["postgres", "clickhouse"]),
        host: z.string().min(1).max(255),
        port: z.number().int().min(1).max(65_535).optional(),
        database: z.string().min(1).max(128),
        username: z.string().max(128).optional(),
        password: z.string().max(500).optional(),
        ssl: z.boolean().optional(),
        sql: z.string().min(1).max(65_536),
        maxRows: z.number().int().min(1).max(500_000).optional(),
      })
      .optional(),
    mcp: z
      .object({
        prompt: z.string().max(4_000),
        allowedTools: z.array(z.string().min(1).max(120)).max(50).optional(),
        maxSteps: z.number().int().min(1).max(15).optional(),
        refreshMode: z.enum(["recipe", "llm"]).optional(),
        recipe: z
          .object({
            steps: z
              .array(
                z.object({
                  tool: z.string().min(1).max(120),
                  args: z.record(z.unknown()),
                  dataPath: z.string().max(200).optional(),
                }),
              )
              .max(20),
            columnMap: z.record(z.string().max(200)).optional(),
            generatedAt: z.string(),
            prompt: z.string().max(4_000),
          })
          .optional(),
      })
      .optional(),
  })
  .passthrough();

export const storedApiSourceSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]{1,60}$/),
  label: z.string().min(1).max(80),
  kind: z.literal("api"),
  columns: z.array(z.string().min(1).max(120)).min(1).max(160),
  rows: z.array(z.record(z.unknown())).max(50_000),
  /** Authoritative row count when rows are stored in ClickHouse (`rows: []` in JSON). */
  rowCount: z.number().int().nonnegative().optional(),
  clickhouse: clickhouseRefSchema,
  fetchedAt: z.string(),
  fetchedBy: z.string().max(120).optional(),
  sourceKey: z.string().max(64).optional(),
  sourceName: z.string().max(120).optional(),
  connection: sourceConnectionSchema,
});
type StoredApiSource = z.infer<typeof storedApiSourceSchema>;

const ID = /^[A-Za-z0-9_-]{1,60}$/;

function dir(kind: "sources" | "cubes"): string {
  return path.resolve(process.cwd(), getConfig().DATA_MODEL_DIR, kind);
}

function fileFor(kind: "sources" | "cubes", id: string): string | null {
  if (!ID.test(id)) return null;
  const d = dir(kind);
  const file = path.resolve(d, `${id}.json`);
  return path.dirname(file) === d ? file : null;
}

async function readRecord(kind: "sources" | "cubes", id: string): Promise<unknown> {
  if (!ID.test(id)) return null;
  if (isDatabaseConfigured()) {
    const table = kind === "sources" ? "source_tables" : "cube_definitions";
    const rows = await query<{ payload: unknown }>(`SELECT payload FROM ${table} WHERE id = $1 LIMIT 1`, [id]);
    return rows[0]?.payload ?? null;
  }
  const file = fileFor(kind, id);
  if (!file) return null;
  try {
    return JSON.parse((await readFile(file, "utf8")).replace(/^\uFEFF/, ""));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error(JSON.stringify({ event: "data_model_read_failed", kind, id, error: String(err) }));
    }
    return null;
  }
}

async function writeRecord(
  kind: "sources" | "cubes",
  id: string,
  value: unknown,
  meta?: { sourceKind?: string; updatedBy?: string },
): Promise<void> {
  if (!ID.test(id)) throw new Error("invalid id");
  if (isDatabaseConfigured()) {
    if (kind === "sources") {
      const sk = meta?.sourceKind ?? ((value as { kind?: string })?.kind || "csv");
      await getPool().query(
        `INSERT INTO source_tables (id, kind, payload, updated_by, updated_at)
         VALUES ($1, $2, $3::jsonb, $4, now())
         ON CONFLICT (id) DO UPDATE
         SET kind = EXCLUDED.kind,
             payload = EXCLUDED.payload,
             updated_by = EXCLUDED.updated_by,
             updated_at = now()`,
        [id, sk, JSON.stringify(value), meta?.updatedBy ?? null],
      );
    } else {
      await getPool().query(
        `INSERT INTO cube_definitions (id, payload, updated_by, updated_at)
         VALUES ($1, $2::jsonb, $3, now())
         ON CONFLICT (id) DO UPDATE
         SET payload = EXCLUDED.payload,
             updated_by = EXCLUDED.updated_by,
             updated_at = now()`,
        [id, JSON.stringify(value), meta?.updatedBy ?? null],
      );
    }
    return;
  }
  const file = fileFor(kind, id);
  if (!file) throw new Error("invalid id");
  await mkdir(dir(kind), { recursive: true });
  await writeFileAtomic(file, JSON.stringify(value));
}

async function listRecordIds(kind: "sources" | "cubes"): Promise<string[]> {
  if (isDatabaseConfigured()) {
    const table = kind === "sources" ? "source_tables" : "cube_definitions";
    const rows = await query<{ id: string }>(`SELECT id FROM ${table} ORDER BY id ASC`);
    return rows.map((r) => String(r.id));
  }
  const names = await readdir(dir(kind)).catch(() => [] as string[]);
  return names.filter((n) => n.endsWith(".json")).map((n) => n.slice(0, -5)).sort();
}

async function removeRecord(kind: "sources" | "cubes", id: string): Promise<void> {
  if (!ID.test(id)) return;
  if (isDatabaseConfigured()) {
    const table = kind === "sources" ? "source_tables" : "cube_definitions";
    await getPool().query(`DELETE FROM ${table} WHERE id = $1`, [id]);
    return;
  }
  const file = fileFor(kind, id);
  if (file) await unlink(file).catch(() => undefined);
}

// ── Sources ──────────────────────────────────────────────────────────────────

const SAMPLE_INFO = (): SourceInfo => ({
  ...SAMPLE_SOURCE,
  kind: "sample",
  description: "Erzeugte Beispieldaten: eine Zeile pro Ticket, 16 Wochen, zwei Teams, erfundene Namen.",
  columns: SAMPLE_COLUMNS,
  rowCount: sampleRows().length,
  asOf: `${SAMPLE_TODAY}T23:59:59Z`,
});

function info(s: StoredSource): SourceInfo {
  return {
    id: s.id,
    label: s.label,
    kind: "csv",
    description: "Hochgeladene CSV-Datei.",
    columns: s.columns,
    rowCount: s.rowCount ?? s.rows.length,
    asOf: s.uploadedAt,
    uploadedBy: s.uploadedBy,
    ...(s.clickhouse ? { clickhouse: s.clickhouse } : {}),
  };
}

function apiInfo(s: StoredApiSource): SourceInfo {
  const url = s.connection.url ?? s.connection.baseUrl;
  const db = s.connection.db;
  const description = db
    ? `Datenbank (${db.dialect === "clickhouse" ? "ClickHouse" : "PostgreSQL"}): ${db.host}/${db.database}.`
    : s.connection.sql?.trim()
      ? "ClickHouse SQL-Dataset."
      : `API-Quelle: ${url ?? "keine URL"}.`;
  return {
    id: s.id,
    label: s.label,
    kind: "api",
    description,
    columns: s.columns,
    rowCount: s.rowCount ?? s.rows.length,
    asOf: s.fetchedAt,
    uploadedBy: s.fetchedBy,
    ...(url ? { url } : {}),
    ...(s.clickhouse ? { clickhouse: s.clickhouse } : {}),
  };
}

function clickHouseInfo(s: StoredClickHouseSource): SourceInfo {
  const fq = s.database ? `${s.database}.${s.table}` : s.table;
  return {
    id: s.id,
    label: s.label,
    kind: "clickhouse",
    description: s.description ?? `ClickHouse-Tabelle: ${fq}.`,
    columns: s.columns,
    rowCount: s.rowCount,
    asOf: s.refreshedAt ?? new Date(0).toISOString(),
    clickhouse: {
      ...(s.database ? { database: s.database } : {}),
      table: s.table,
      mode: s.mode,
    },
  };
}

/** Reads a stored source table (CSV, API, or ClickHouse descriptor) by id; null if it does not exist. */
async function storedTable(id: string): Promise<{ info: SourceInfo; rows: SourceRow[] } | null> {
  const raw = await readRecord("sources", id);
  if (raw === null) return null;
  const csv = storedSourceSchema.safeParse(raw);
  if (csv.success) return { info: info(csv.data), rows: csv.data.rows };
  const api = storedApiSourceSchema.safeParse(raw);
  if (api.success) return { info: apiInfo(api.data), rows: api.data.rows };
  const ch = storedClickHouseSourceSchema.safeParse(raw);
  if (ch.success) return { info: clickHouseInfo(ch.data), rows: [] };
  return null;
}

export async function listSourceTables(): Promise<SourceInfo[]> {
  const stored = await Promise.all((await listRecordIds("sources")).map(async (id) => (await storedTable(id))?.info ?? null));
  return [SAMPLE_INFO(), ...stored.filter((s): s is SourceInfo => s !== null)];
}

export async function loadSourceTable(id: string): Promise<{ info: SourceInfo; rows: SourceRow[] } | null> {
  if (id === SAMPLE_SOURCE.id) return { info: SAMPLE_INFO(), rows: sampleRows() };
  return storedTable(id);
}

/** Size of a stored source JSON file in bytes, or undefined if stored in PostgreSQL or missing on disk. */
export async function sourceFileSize(id: string): Promise<number | undefined> {
  if (isDatabaseConfigured()) return undefined;
  const file = fileFor("sources", id);
  if (!file) return undefined;
  try {
    return (await stat(file)).size;
  } catch {
    return undefined;
  }
}

/** Clears all rows of a stored source table while preserving its columns, connection and metadata. */
export async function emptySourceTable(id: string): Promise<boolean> {
  const raw = await readRecord("sources", id);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const csv = storedSourceSchema.safeParse(raw);
  const api = csv.success ? null : storedApiSourceSchema.safeParse(raw);
  if (!csv.success && !api?.success) return false;
  if (isClickHouseConfigured()) {
    await truncateClickHouseSourceTable(id);
  }
  await writeRecord("sources", id, { ...(raw as Record<string, unknown>), rows: [], rowCount: 0 }, {
    sourceKind: csv.success ? "csv" : "api",
  });
  return true;
}

export async function saveCsvSource(input: { id: string; label: string; columns: string[]; rows: SourceRow[]; uploadedBy?: string }): Promise<void> {
  const uploadedAt = new Date().toISOString();
  if (isClickHouseConfigured()) {
    const target = await replaceClickHouseSourceTable(input.id, input.columns, input.rows);
    const value = storedSourceSchema.parse({
      id: input.id,
      label: input.label,
      columns: input.columns,
      rows: [],
      rowCount: input.rows.length,
      clickhouse: { database: target.database, table: target.table, mode: target.mode },
      uploadedAt,
      ...(input.uploadedBy ? { uploadedBy: input.uploadedBy } : {}),
    });
    await writeRecord("sources", value.id, value, { sourceKind: "csv", updatedBy: input.uploadedBy });
    return;
  }
  const value = storedSourceSchema.parse({ ...input, rowCount: input.rows.length, uploadedAt });
  await writeRecord("sources", value.id, value, { sourceKind: "csv", updatedBy: input.uploadedBy });
}

/**
 * Streams a CSV string or AsyncIterable directly into ClickHouse Bronze in 25k-row
 * batches with constant Node.js RAM, keeping only a bounded 200-row sample for
 * `suggestMapping`. Falls back to `parseCsv` when ClickHouse is not configured.
 */
export async function saveCsvSourceStream(input: {
  id: string;
  label: string;
  csv: string | AsyncIterable<string | Uint8Array>;
  uploadedBy?: string;
}): Promise<{ ok: true; columns: string[]; rowCount: number; sampleRows: SourceRow[] } | { ok: false; error: string }> {
  if (!isClickHouseConfigured()) {
    if (typeof input.csv !== "string") {
      return { ok: false, error: "Streaming-CSV-Import erfordert ClickHouse." };
    }
    const table = parseCsv(input.csv);
    if ("error" in table) return { ok: false, error: table.error };
    await saveCsvSource({
      id: input.id,
      label: input.label,
      columns: table.columns,
      rows: table.rows,
      uploadedBy: input.uploadedBy,
    });
    return {
      ok: true,
      columns: table.columns,
      rowCount: table.rows.length,
      sampleRows: table.rows.slice(0, 200),
    };
  }

  let writer: ClickHouseStreamWriter | null = null;
  const sampleRows: SourceRow[] = [];

  try {
    const res = await streamCsv(
      input.csv,
      async (cols, batch) => {
        if (!writer) {
          writer = await createClickHouseStreamWriter(input.id, cols);
        }
        if (sampleRows.length < 200) {
          const take = Math.min(200 - sampleRows.length, batch.length);
          for (let i = 0; i < take; i += 1) sampleRows.push(batch[i]!);
        }
        await writer.writeBatch(batch);
      },
      { batchSize: 25_000, maxRows: 5_000_000, maxColumns: 160 },
    );

    if (!res.ok) {
      if (writer) await (writer as ClickHouseStreamWriter).abort();
      return { ok: false, error: res.error };
    }
    if (!writer) {
      return { ok: false, error: "Die Datei braucht eine Kopfzeile und mindestens eine Datenzeile." };
    }

    const { target, rowCount } = await (writer as ClickHouseStreamWriter).commit();
    const uploadedAt = new Date().toISOString();
    const value = storedSourceSchema.parse({
      id: input.id,
      label: input.label,
      columns: res.columns,
      rows: [],
      rowCount,
      clickhouse: { database: target.database, table: target.table, mode: target.mode },
      uploadedAt,
      ...(input.uploadedBy ? { uploadedBy: input.uploadedBy } : {}),
    });
    await writeRecord("sources", value.id, value, { sourceKind: "csv", updatedBy: input.uploadedBy });
    return { ok: true, columns: res.columns, rowCount, sampleRows };
  } catch (err) {
    if (writer) await (writer as ClickHouseStreamWriter).abort();
    return { ok: false, error: err instanceof Error ? err.message : "CSV-Import fehlgeschlagen." };
  }
}

/**
 * The data_sources reference of an API source table (key/name of the saved
 * source it was created from); null when the table is not an API source or
 * was created from a direct connection.
 */
export async function loadApiSourceMeta(id: string): Promise<{ sourceKey?: string; sourceName?: string } | null> {
  const raw = await readRecord("sources", id);
  const parsed = storedApiSourceSchema.safeParse(raw);
  if (!parsed.success) return null;
  return {
    ...(parsed.data.sourceKey ? { sourceKey: parsed.data.sourceKey } : {}),
    ...(parsed.data.sourceName ? { sourceName: parsed.data.sourceName } : {}),
  };
}

/** Lists all stored API/MCP source tables (used by the background scheduler). */
export async function listApiSources(): Promise<
  Array<{
    id: string;
    label: string;
    sourceKey?: string;
    sourceName?: string;
    fetchedAt: string;
    rowCount: number;
  }>
> {
  const ids = await listRecordIds("sources");
  const out: Array<{
    id: string;
    label: string;
    sourceKey?: string;
    sourceName?: string;
    fetchedAt: string;
    rowCount: number;
  }> = [];
  for (const id of ids) {
    const parsed = storedApiSourceSchema.safeParse(await readRecord("sources", id));
    if (!parsed.success) continue;
    out.push({
      id: parsed.data.id,
      label: parsed.data.label,
      ...(parsed.data.sourceKey ? { sourceKey: parsed.data.sourceKey } : {}),
      ...(parsed.data.sourceName ? { sourceName: parsed.data.sourceName } : {}),
      fetchedAt: parsed.data.fetchedAt,
      rowCount: parsed.data.rowCount ?? parsed.data.rows.length,
    });
  }
  return out;
}

/** Saves an API source table (rows into ClickHouse when configured, else JSON). */
export async function saveApiSource(input: {
  id: string;
  label: string;
  columns: string[];
  rows: SourceRow[];
  fetchedBy?: string;
  sourceKey?: string;
  sourceName?: string;
  connection: SourceConnection;
}): Promise<void> {
  const fetchedAt = new Date().toISOString();
  const useClickHouse = isClickHouseConfigured();
  const chTarget = useClickHouse
    ? await replaceClickHouseSourceTable(input.id, input.columns, input.rows)
    : undefined;
  const value = storedApiSourceSchema.parse({
    id: input.id,
    label: input.label,
    kind: "api",
    columns: input.columns,
    rows: useClickHouse ? [] : input.rows,
    rowCount: input.rows.length,
    ...(chTarget ? { clickhouse: { database: chTarget.database, table: chTarget.table, mode: chTarget.mode } } : {}),
    fetchedAt,
    ...(input.fetchedBy ? { fetchedBy: input.fetchedBy } : {}),
    ...(input.sourceKey ? { sourceKey: input.sourceKey } : {}),
    ...(input.sourceName ? { sourceName: input.sourceName } : {}),
    connection: encryptConnection(input.connection),
  });
  await writeRecord("sources", value.id, value, { sourceKind: "api", updatedBy: input.fetchedBy });
}

/** Drops the saved-source reference of an API source table: it keeps its rows but no longer counts as fed by that source. */
export async function detachApiSource(id: string): Promise<void> {
  const parsed = storedApiSourceSchema.safeParse(await readRecord("sources", id));
  if (!parsed.success) return;
  const { sourceKey: _k, sourceName: _n, ...rest } = parsed.data;
  void _k;
  void _n;
  await writeRecord("sources", id, rest, { sourceKind: "api" });
}

/**
 * Reloads an API/MCP/Jira/Excel source table from its stored connection.
 *
 * - Enforces `schemaPolicy` (`evolve` | `warn` | `strict`) BEFORE swapping live tables.
 * - Streams paginated HTTP/CSV batches directly into a ClickHouse staging table when
 *   ClickHouse is configured, swapping atomically on success (`EXCHANGE TABLES`).
 * - Check drift over all pages before publishing. Failed staging leaves live rows unchanged.
 */
export async function refreshApiSource(
  id: string,
  updatedBy?: string,
  opts?: { forceMcpMode?: "llm" | "recipe"; schemaPolicy?: SchemaDriftPolicy; assertLease?: () => Promise<void> },
): Promise<
  | {
      ok: true;
      rows: SourceRow[];
      sample: SourceRow[];
      rowCount: number;
      columns: string[];
      asOf: string;
      added: string[];
      removed: string[];
      driftPolicy: SchemaDriftPolicy;
      driftWarning?: string | null;
      sourceKey?: string;
      sourceLabel: string;
      extractionMode?: "recipe" | "llm_capture" | "llm_json";
      toolCalls?: McpToolTraceEntry[];
    }
  | {
      ok: false;
      error: string;
      retryable?: boolean;
      driftBlocked?: boolean;
      added?: string[];
      removed?: string[];
      driftPolicy?: SchemaDriftPolicy;
      sourceKey?: string;
      sourceLabel?: string;
    }
> {
  const raw = await readRecord("sources", id);
  const parsed = storedApiSourceSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, retryable: false, error: "Die Quellentabelle dieses Cubes ist keine API- oder MCP-Quelle." };
  const current = parsed.data;

  // When linked to a saved data source, use its latest connection and schema policy.
  const linkedSource = current.sourceKey
    ? (await listSources()).find((s) => s.key === current.sourceKey)
    : undefined;
  if (linkedSource && !linkedSource.enabled) return { ok: false, retryable: false, error: "Die Quelle wurde deaktiviert." };
  const effectiveConnection: SourceConnection =
    linkedSource?.config.connection ?? decryptConnection(current.connection);
  const driftPolicy = normalizeSchemaDriftPolicy(opts?.schemaPolicy ?? linkedSource?.config.schemaPolicy);
  const useClickHouse = isClickHouseConfigured();

  let writer: ClickHouseStreamWriter | null = null;
  let streamedColumns: string[] | null = null;
  const sample: SourceRow[] = [];

  try {
    const fetched = await fetchSourceData(effectiveConnection, {
      mode: "sync",
      forceMcpMode: opts?.forceMcpMode,
      expectedColumns: current.columns,
      ...(useClickHouse
        ? {
            onBatch: async (batchRows, fields) => {
              if (fields.length > 160) throw new Error("Maximal 160 Quellspalten erlaubt.");
              if (!writer || !streamedColumns) {
                streamedColumns = [...fields];
                writer = await createClickHouseStreamWriter(current.id, streamedColumns);
              } else {
                // Optional fields may first occur on a later page. Keep earlier rows in staging.
                const extra = fields.filter(c => !streamedColumns!.includes(c));
                await writer.extendColumns(extra);
                streamedColumns.push(...extra);
              }
              if (sample.length < 8) {
                const take = Math.min(8 - sample.length, batchRows.length);
                for (let i = 0; i < take; i += 1) sample.push(batchRows[i]!);
              }
              await writer.writeBatch(batchRows);
            },
          }
        : {}),
    });

    if (!fetched.ok) {
      if (writer) await (writer as ClickHouseStreamWriter).abort();
      return {
        ok: false,
        error: fetched.error ?? "Die Quelle konnte nicht geladen werden.",
        driftPolicy,
        sourceKey: current.sourceKey,
        sourceLabel: current.label,
      };
    }

    const columns = streamedColumns ?? (fetched.fields ?? []);
    const returnedRows = fetched.rows ?? [];
    const totalRows = fetched.rowCount ?? returnedRows.length;

    if (totalRows === 0 || columns.length === 0) {
      if (writer) await (writer as ClickHouseStreamWriter).abort();
      return {
        ok: false,
        error: "Der Endpunkt lieferte keine Datenzeilen (Format/Datenpfad prüfen).",
        driftPolicy,
        sourceKey: current.sourceKey,
        sourceLabel: current.label,
      };
    }
    if (!useClickHouse && totalRows > 50_000) {
      return {
        ok: false,
        error: "Mehr als 50.000 Zeilen sind nicht möglich.",
        driftPolicy,
        sourceKey: current.sourceKey,
        sourceLabel: current.label,
      };
    }

    const drift = evaluateSchemaDrift(current.columns, columns, driftPolicy);
    if (!drift.allowed) {
      if (writer) await (writer as ClickHouseStreamWriter).abort();
      return {
        ok: false,
        error: drift.blockReason ?? "Schema-Drift blockiert.",
        driftBlocked: true,
        added: drift.added,
        removed: drift.removed,
        driftPolicy: drift.policy,
        sourceKey: current.sourceKey,
        sourceLabel: current.label,
      };
    }

    let chTarget: ClickHouseTarget | undefined;
    if (useClickHouse) {
      if (!writer) {
        writer = await createClickHouseStreamWriter(current.id, columns);
        await writer.writeBatch(returnedRows);
      }
      await opts?.assertLease?.();
      chTarget = (await (writer as ClickHouseStreamWriter).commit()).target;
    }

    if (sample.length === 0) {
      const srcSample = fetched.sample && fetched.sample.length > 0 ? fetched.sample : returnedRows;
      for (const r of srcSample.slice(0, 8)) sample.push(r);
    }

    await opts?.assertLease?.();
    // Persist newly discovered MCP recipe onto both the cube table and the saved source (Hybrid mode).
    let nextConnection: SourceConnection = effectiveConnection;
    if (effectiveConnection.mcp && fetched.recipe) {
      nextConnection = {
        ...effectiveConnection,
        mcp: {
          ...effectiveConnection.mcp,
          recipe: fetched.recipe,
        },
      };
      if (linkedSource) {
        await updateSource(linkedSource.id, {
          config: { ...linkedSource.config, connection: nextConnection },
        }).catch(() => undefined);
      }
    }

    const next: StoredApiSource = {
      ...current,
      columns,
      rows: useClickHouse ? [] : returnedRows,
      rowCount: totalRows,
      ...(chTarget ? { clickhouse: { database: chTarget.database, table: chTarget.table, mode: chTarget.mode } } : {}),
      connection: encryptConnection(nextConnection),
      fetchedAt: new Date().toISOString(),
      ...(updatedBy ? { fetchedBy: updatedBy } : {}),
    };
    await opts?.assertLease?.();
    await writeRecord("sources", next.id, next, { sourceKind: "api", updatedBy });

    return {
      ok: true,
      rows: useClickHouse ? sample : returnedRows,
      sample,
      rowCount: totalRows,
      columns,
      asOf: next.fetchedAt,
      added: drift.added,
      removed: drift.removed,
      driftPolicy: drift.policy,
      driftWarning: drift.warning,
      ...(current.sourceKey ? { sourceKey: current.sourceKey } : {}),
      sourceLabel: current.label,
      ...(fetched.extractionMode ? { extractionMode: fetched.extractionMode } : {}),
      ...(fetched.toolCalls ? { toolCalls: fetched.toolCalls } : {}),
    };
  } catch (err) {
    if (writer) await (writer as ClickHouseStreamWriter).abort();
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Die Quelle konnte nicht geladen werden.",
      driftPolicy,
      sourceKey: current.sourceKey,
      sourceLabel: current.label,
    };
  }
}

// ── Cube definitions ─────────────────────────────────────────────────────────

export type StoredDefinition = CubeDefinition & { builtin: boolean; updatedAt?: string; updatedBy?: string };

async function customDefinition(id: string): Promise<StoredDefinition | null> {
  const raw = (await readRecord("cubes", id)) as { updatedAt?: string; updatedBy?: string } | null;
  const parsed = cubeDefinitionSchema.safeParse(raw);
  if (!parsed.success) return null;
  return { ...parsed.data, builtin: false, updatedAt: raw?.updatedAt, updatedBy: raw?.updatedBy };
}

export async function listDefinitions(): Promise<StoredDefinition[]> {
  const custom = await Promise.all((await listRecordIds("cubes")).filter((id) => !isBuiltinCube(id)).map(customDefinition));
  return [...BUILTIN_DEFINITIONS.map((d) => ({ ...d, builtin: true })), ...custom.filter((d): d is StoredDefinition => d !== null)];
}

export async function loadDefinition(id: string): Promise<StoredDefinition | null> {
  const builtin = BUILTIN_DEFINITIONS.find((d) => d.id === id);
  if (builtin) return { ...builtin, builtin: true };
  return customDefinition(id);
}

export async function saveDefinition(def: CubeDefinition, updatedBy?: string): Promise<void> {
  if (isBuiltinCube(def.id)) throw new Error("builtin");
  await writeRecord("cubes", def.id, { ...def, updatedAt: new Date().toISOString(), updatedBy }, { updatedBy });
  invalidateClickHouseSilverCache(def.id);
}

/** Deletes a definition, its Silver table, and its unshared Bronze source when no other definition uses it. */
export async function deleteDefinition(id: string): Promise<void> {
  const def = await customDefinition(id);
  if (!def) return;
  await removeRecord("cubes", id);
  if (isClickHouseConfigured()) {
    await dropClickHouseSilverTable(id).catch(() => undefined);
  }
  const others = await listDefinitions();
  if (def.source !== SAMPLE_SOURCE.id && !others.some((d) => d.source === def.source)) {
    await removeRecord("sources", def.source);
    if (isClickHouseConfigured()) {
      await dropClickHouseSourceTable(def.source);
    }
  }
}

export async function definitionIdTaken(id: string): Promise<boolean> {
  return (await loadDefinition(id)) !== null;
}

/**
 * Makes the stored definitions known to the cube registry. Call it on the server
 * before anything that looks up a cube by id (pages, API routes, guards).
 */
export async function ensureCubes(): Promise<StoredDefinition[]> {
  const [defs, sources] = await Promise.all([listDefinitions(), listSourceTables()]);
  registerCubes(
    defs
      .filter((d) => !d.builtin)
      .map((d) => {
        const s = sources.find((x) => x.id === d.source);
        return cubeFromDefinition(d, s ? { id: s.id, label: s.label } : undefined);
      }),
  );
  return defs;
}

// ── CSV ──────────────────────────────────────────────────────────────────────

/** Parses CSV text: `;`, `,` or tab as separator (detected), quotes, first line = column names. */
export function parseCsv(
  text: string,
  opts?: { maxRows?: number; maxColumns?: number },
): { columns: string[]; rows: SourceRow[] } | { error: string } {
  const maxRows = opts?.maxRows ?? (isClickHouseConfigured() ? 2_000_000 : 50_000);
  const maxColumns = opts?.maxColumns ?? (isClickHouseConfigured() ? 160 : 80);
  const src = text.replace(/^\uFEFF/, "");
  const head = src.slice(0, src.indexOf("\n") === -1 ? src.length : src.indexOf("\n"));
  const sep = [";", "\t", ","].map((s) => ({ s, n: head.split(s).length })).sort((a, b) => b.n - a.n)[0].s;

  const records: string[][] = [];
  let field = "";
  let record: string[] = [];
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"' && field === "") quoted = true;
    else if (ch === sep) {
      record.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      record.push(field);
      field = "";
      if (record.some((f) => f.trim() !== "")) records.push(record);
      record = [];
    } else field += ch;
  }
  record.push(field);
  if (record.some((f) => f.trim() !== "")) records.push(record);

  if (records.length < 2) return { error: "Die Datei braucht eine Kopfzeile und mindestens eine Datenzeile." };
  const columns = records[0].map((c, i) => c.trim() || `spalte_${i + 1}`);
  if (columns.length > maxColumns) return { error: `Mehr als ${maxColumns} Spalten sind nicht möglich.` };
  if (new Set(columns).size !== columns.length) return { error: "Spaltennamen in der Kopfzeile müssen eindeutig sein." };
  if (records.length - 1 > maxRows) return { error: `Mehr als ${maxRows.toLocaleString("de-DE")} Zeilen sind nicht möglich.` };
  const rows = records.slice(1).map((r) => Object.fromEntries(columns.map((c, i) => [c, (r[i] ?? "").trim()])));
  return { columns, rows };
}
