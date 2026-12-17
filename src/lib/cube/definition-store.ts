import "server-only";
import { mkdir, readdir, readFile, stat, unlink } from "node:fs/promises";
import { writeFileAtomic } from "@/lib/atomic-write";
import path from "node:path";
import { z } from "zod";
import { getConfig } from "@/lib/config";
import { isClickHouseConfigured } from "@/lib/db/clickhouse";
import { decryptConnection, encryptConnection } from "@/lib/source-secrets";
import { listSources, updateSource } from "@/lib/sources";
import type { McpToolTraceEntry, SourceConnection } from "@/lib/source-types";
import { BUILTIN_DEFINITIONS, isBuiltinCube } from "./builtin";
import {
  dropClickHouseSourceTable,
  replaceClickHouseSourceTable,
  truncateClickHouseSourceTable,
} from "./clickhouse-store";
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
 * - Sources are flat tables. The sample ticket table is built in; uploaded CSV
 *   files are stored as JSON in `DATA_MODEL_DIR/sources`.
 * - Cube definitions (column mappings) made in "Datenmodell" are stored in
 *   `DATA_MODEL_DIR/cubes`. The built-in ones live in code (`builtin.ts`).
 *
 * Files are written through a temp file and rename, like reports. PostgreSQL is
 * the place for this once the history store is mandatory (open point).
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

const storedSourceSchema = z.object({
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

const storedApiSourceSchema = z.object({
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

async function readJson(kind: "sources" | "cubes", id: string): Promise<unknown> {
  const file = fileFor(kind, id);
  if (!file) return null;
  try {
    return JSON.parse((await readFile(file, "utf8")).replace(/^﻿/, ""));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error(JSON.stringify({ event: "data_model_read_failed", kind, id, error: String(err) }));
    }
    return null;
  }
}

async function writeJson(kind: "sources" | "cubes", id: string, value: unknown): Promise<void> {
  const file = fileFor(kind, id);
  if (!file) throw new Error("invalid id");
  await mkdir(dir(kind), { recursive: true });
  await writeFileAtomic(file, JSON.stringify(value));
}

async function ids(kind: "sources" | "cubes"): Promise<string[]> {
  const names = await readdir(dir(kind)).catch(() => [] as string[]);
  return names.filter((n) => n.endsWith(".json")).map((n) => n.slice(0, -5)).sort();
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
  return {
    id: s.id,
    label: s.label,
    kind: "api",
    description: `API-Quelle: ${url ?? "keine URL"}.`,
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
  const raw = await readJson("sources", id);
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
  const stored = await Promise.all((await ids("sources")).map(async (id) => (await storedTable(id))?.info ?? null));
  return [SAMPLE_INFO(), ...stored.filter((s): s is SourceInfo => s !== null)];
}

export async function loadSourceTable(id: string): Promise<{ info: SourceInfo; rows: SourceRow[] } | null> {
  if (id === SAMPLE_SOURCE.id) return { info: SAMPLE_INFO(), rows: sampleRows() };
  return storedTable(id);
}

/** Size of a stored source JSON file in bytes, or undefined if it does not exist on disk. */
export async function sourceFileSize(id: string): Promise<number | undefined> {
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
  const raw = await readJson("sources", id);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const csv = storedSourceSchema.safeParse(raw);
  const api = csv.success ? null : storedApiSourceSchema.safeParse(raw);
  if (!csv.success && !api?.success) return false;
  if (isClickHouseConfigured()) {
    await truncateClickHouseSourceTable(id);
  }
  await writeJson("sources", id, { ...(raw as Record<string, unknown>), rows: [], rowCount: 0 });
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
    await writeJson("sources", value.id, value);
    return;
  }
  const value = storedSourceSchema.parse({ ...input, rowCount: input.rows.length, uploadedAt });
  await writeJson("sources", value.id, value);
}

/**
 * The data_sources reference of an API source table (key/name of the saved
 * source it was created from); null when the table is not an API source or
 * was created from a direct connection.
 */
export async function loadApiSourceMeta(id: string): Promise<{ sourceKey?: string; sourceName?: string } | null> {
  const raw = await readJson("sources", id);
  const parsed = storedApiSourceSchema.safeParse(raw);
  if (!parsed.success) return null;
  return {
    ...(parsed.data.sourceKey ? { sourceKey: parsed.data.sourceKey } : {}),
    ...(parsed.data.sourceName ? { sourceName: parsed.data.sourceName } : {}),
  };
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
  await writeJson("sources", value.id, value);
}

/** Drops the saved-source reference of an API source table: it keeps its rows but no longer counts as fed by that source. */
export async function detachApiSource(id: string): Promise<void> {
  const parsed = storedApiSourceSchema.safeParse(await readJson("sources", id));
  if (!parsed.success) return;
  const { sourceKey: _k, sourceName: _n, ...rest } = parsed.data;
  void _k;
  void _n;
  await writeJson("sources", id, rest);
}

/**
 * Reloads an API source table from its stored connection. On any error the
 * stored rows stay intact (no partial update). Returns the new rows plus the
 * columns that appeared (added) or disappeared (removed) compared to before.
 */
export async function refreshApiSource(
  id: string,
  updatedBy?: string,
  opts?: { forceMcpMode?: "llm" | "recipe" },
): Promise<
  | {
      ok: true;
      rows: SourceRow[];
      columns: string[];
      asOf: string;
      added: string[];
      removed: string[];
      extractionMode?: "recipe" | "llm_capture" | "llm_json";
      toolCalls?: McpToolTraceEntry[];
    }
  | { ok: false; error: string }
> {
  const raw = await readJson("sources", id);
  const parsed = storedApiSourceSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, error: "Die Quellentabelle dieses Cubes ist keine API- oder MCP-Quelle." };
  const current = parsed.data;

  // When linked to a saved data source, use its latest connection (updated prompt, headers, recipe, refreshMode).
  const linkedSource = current.sourceKey
    ? (await listSources()).find((s) => s.key === current.sourceKey)
    : undefined;
  const effectiveConnection: SourceConnection =
    linkedSource?.config.connection ?? decryptConnection(current.connection);

  const fetched = await fetchSourceData(effectiveConnection, {
    forceMcpMode: opts?.forceMcpMode,
    expectedColumns: current.columns,
  });
  if (!fetched.ok) return { ok: false, error: fetched.error ?? "Die Quelle konnte nicht geladen werden." };
  const rows = fetched.rows ?? [];
  if (rows.length === 0) return { ok: false, error: "Der Endpunkt lieferte keine Datenzeilen (Format/Datenpfad prüfen)." };
  const useClickHouse = isClickHouseConfigured();
  if (!useClickHouse && rows.length > 50_000) return { ok: false, error: "Mehr als 50.000 Zeilen sind nicht möglich." };

  const columns = fetched.fields ?? [];
  const before = new Set(current.columns);
  const after = new Set(columns);
  const added = columns.filter((c) => !before.has(c));
  const removed = current.columns.filter((c) => !after.has(c));

  const chTarget = useClickHouse
    ? await replaceClickHouseSourceTable(current.id, columns, rows)
    : undefined;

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
    rows: useClickHouse ? [] : rows,
    rowCount: rows.length,
    ...(chTarget ? { clickhouse: { database: chTarget.database, table: chTarget.table, mode: chTarget.mode } } : {}),
    connection: encryptConnection(nextConnection),
    fetchedAt: new Date().toISOString(),
    ...(updatedBy ? { fetchedBy: updatedBy } : {}),
  };
  await writeJson("sources", next.id, next);
  return {
    ok: true,
    rows,
    columns,
    asOf: next.fetchedAt,
    added,
    removed,
    ...(fetched.extractionMode ? { extractionMode: fetched.extractionMode } : {}),
    ...(fetched.toolCalls ? { toolCalls: fetched.toolCalls } : {}),
  };
}

async function remove(kind: "sources" | "cubes", id: string): Promise<void> {
  const file = fileFor(kind, id);
  if (file) await unlink(file).catch(() => undefined);
}

// ── Cube definitions ─────────────────────────────────────────────────────────

export type StoredDefinition = CubeDefinition & { builtin: boolean; updatedAt?: string; updatedBy?: string };

async function customDefinition(id: string): Promise<StoredDefinition | null> {
  const raw = (await readJson("cubes", id)) as { updatedAt?: string; updatedBy?: string } | null;
  const parsed = cubeDefinitionSchema.safeParse(raw);
  if (!parsed.success) return null;
  return { ...parsed.data, builtin: false, updatedAt: raw?.updatedAt, updatedBy: raw?.updatedBy };
}

export async function listDefinitions(): Promise<StoredDefinition[]> {
  const custom = await Promise.all((await ids("cubes")).filter((id) => !isBuiltinCube(id)).map(customDefinition));
  return [...BUILTIN_DEFINITIONS.map((d) => ({ ...d, builtin: true })), ...custom.filter((d): d is StoredDefinition => d !== null)];
}

export async function loadDefinition(id: string): Promise<StoredDefinition | null> {
  const builtin = BUILTIN_DEFINITIONS.find((d) => d.id === id);
  if (builtin) return { ...builtin, builtin: true };
  return customDefinition(id);
}

export async function saveDefinition(def: CubeDefinition, updatedBy?: string): Promise<void> {
  if (isBuiltinCube(def.id)) throw new Error("builtin");
  await writeJson("cubes", def.id, { ...def, updatedAt: new Date().toISOString(), updatedBy });
}

/** Deletes a definition and its unshared source (incl. ClickHouse table) when no other definition uses it. */
export async function deleteDefinition(id: string): Promise<void> {
  const def = await customDefinition(id);
  if (!def) return;
  await remove("cubes", id);
  const others = await listDefinitions();
  if (def.source !== SAMPLE_SOURCE.id && !others.some((d) => d.source === def.source)) {
    await remove("sources", def.source);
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
  const src = text.replace(/^﻿/, "");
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
