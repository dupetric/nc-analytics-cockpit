import "server-only";
import { mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { getConfig } from "@/lib/config";
import { BUILTIN_DEFINITIONS, isBuiltinCube } from "./builtin";
import { registerCubes } from "./cubes";
import { SAMPLE_COLUMNS, SAMPLE_SOURCE, SAMPLE_TODAY, sampleRows } from "./dataset";
import { cubeDefinitionSchema, cubeFromDefinition, type CubeDefinition, type SourceRow } from "./definition";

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
  kind: "sample" | "csv";
  description: string;
  columns: string[];
  rowCount: number;
  /** ISO time of the data: upload time, or the fixed end of the sample data. */
  asOf: string;
  uploadedBy?: string;
};

const storedSourceSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]{1,60}$/),
  label: z.string().min(1).max(80),
  columns: z.array(z.string().min(1).max(120)).min(1).max(80),
  rows: z.array(z.record(z.unknown())).max(50_000),
  uploadedAt: z.string(),
  uploadedBy: z.string().max(120).optional(),
});
type StoredSource = z.infer<typeof storedSourceSchema>;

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
  const tmp = `${file}.tmp`;
  await writeFile(tmp, JSON.stringify(value), "utf8");
  await rename(tmp, file);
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
    rowCount: s.rows.length,
    asOf: s.uploadedAt,
    uploadedBy: s.uploadedBy,
  };
}

async function storedSource(id: string): Promise<StoredSource | null> {
  const parsed = storedSourceSchema.safeParse(await readJson("sources", id));
  return parsed.success ? parsed.data : null;
}

export async function listSourceTables(): Promise<SourceInfo[]> {
  const stored = await Promise.all((await ids("sources")).map(storedSource));
  return [SAMPLE_INFO(), ...stored.filter((s): s is StoredSource => s !== null).map(info)];
}

export async function loadSourceTable(id: string): Promise<{ info: SourceInfo; rows: SourceRow[] } | null> {
  if (id === SAMPLE_SOURCE.id) return { info: SAMPLE_INFO(), rows: sampleRows() };
  const s = await storedSource(id);
  return s ? { info: info(s), rows: s.rows } : null;
}

export async function saveCsvSource(input: { id: string; label: string; columns: string[]; rows: SourceRow[]; uploadedBy?: string }): Promise<void> {
  const value = storedSourceSchema.parse({ ...input, uploadedAt: new Date().toISOString() });
  await writeJson("sources", value.id, value);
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

/** Deletes a definition and its CSV source when no other definition uses it. */
export async function deleteDefinition(id: string): Promise<void> {
  const def = await customDefinition(id);
  if (!def) return;
  await remove("cubes", id);
  const others = await listDefinitions();
  if (def.source !== SAMPLE_SOURCE.id && !others.some((d) => d.source === def.source)) await remove("sources", def.source);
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
export function parseCsv(text: string): { columns: string[]; rows: SourceRow[] } | { error: string } {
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
  if (columns.length > 80) return { error: "Mehr als 80 Spalten sind nicht möglich." };
  if (new Set(columns).size !== columns.length) return { error: "Spaltennamen in der Kopfzeile müssen eindeutig sein." };
  if (records.length - 1 > 50_000) return { error: "Mehr als 50.000 Zeilen sind nicht möglich." };
  const rows = records.slice(1).map((r) => Object.fromEntries(columns.map((c, i) => [c, (r[i] ?? "").trim()])));
  return { columns, rows };
}
