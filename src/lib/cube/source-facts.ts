/**
 * Cube ← Quelle: bringt Fakten aus konfigurierten Datenquellen in die Cube-Engine.
 *
 * Eine Quelle liefert dem Cube (config.cube, z. B. "tickets") Fakten über ihr
 * Data-Mapping (config.mapping): jede Mapping-Zeile ist
 *
 *   { from: "<Feldname im Quelldatensatz>", to: "<Ziel>", type?: "<dims|measure>" }
 *
 * - `to` bezeichnet die Cube-Dimension (type "dims"/leer) bzw. das Cube-Measure
 *   (type "measure"). Ein Datensatz erzeugt pro Measure-Zeile eine Fact, deren
 *   `dims` alle Dimension-Zeilen übernimmt.
 * - `config.script` (optional) ist JavaScript, das serverseitig gegen die
 *   geladenen Datensätze als Array läuft (Sandbox, kein node/fs/net etc.).
 *
 * Der Snapshot bleibt die Standard-/Fallback-Quelle: `loadSourceFactsForCube`
 * liefert [] wenn keine aktive Quelle für den Cube konfiguriert ist, und die
 * Aufruferseite (runCubeQuery) mischt Quell-Fakten unter die Snapshot-Fakten.
 */

import { isDatabaseConfigured } from "@/lib/db/pool";
import { listSources } from "@/lib/sources";
import { queryCubeProps } from "./guard";
import type { CubeFact } from "./schema";
import type { DataSource, SourceConfig } from "@/lib/source-types";

/** Ein Quelldatensatz: flache Feld-Wert-Zuordnung. */
export type SourceRow = Record<string, unknown>;

/* ── Daten laden ─────────────────────────────────────────────────────────── */

/**
 * Lädt die Datensätze einer Quelle. baseUrl ohne Protokoll wird relativ zu
 * `public/` aufgelöst (Demo-/Test-Quellen ohne externes Netz); http(s)-URLs
 * werden geholt (JSON-Array oder neugewrappte Objekte).
 */
export async function loadSourceRows(source: DataSource): Promise<SourceRow[]> {
  const conn = source.config.connection ?? {};
  const baseUrl = (conn.baseUrl ?? "").trim();
  if (!baseUrl) return [];

  if (!/^https?:\/\//i.test(baseUrl)) {
    return loadLocalPublicRows(baseUrl);
  }

  const headers: Record<string, string> = { accept: "application/json" };
  if (conn.token) headers.authorization = `Bearer ${conn.token}`;
  else if (conn.username || conn.password) {
    headers.authorization = `Basic ${Buffer.from(`${conn.username ?? ""}:${conn.password ?? ""}`).toString("base64")}`;
  }

  const res = await fetch(baseUrl, { headers, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) return [];
  const data = (await res.json().catch(() => null)) as unknown;
  return normalizeRows(data);
}

/**
 * Lädt eine Datei relativ zu public/ (readonly, nur JSON). Der Pfad wird
 * normalisiert und muss innerhalb von public/ bleiben (kein `..`-Entkommen).
 */
async function loadLocalPublicRows(baseUrl: string): Promise<SourceRow[]> {
  const { readFile } = await import("node:fs/promises");
  const { resolve, sep } = await import("node:path");
  const publicDir = resolve(process.cwd(), "public");
  const target = resolve(publicDir, baseUrl.replace(/^\/+/, ""));
  if (target !== publicDir && !target.startsWith(publicDir + sep)) return [];
  try {
    const text = await readFile(target, "utf8");
    const data = JSON.parse(text) as unknown;
    return normalizeRows(data);
  } catch {
    return [];
  }
}

/** Akzeptiert ein JSON-Array (array of objects) oder {"rows": [...]}. */
function normalizeRows(data: unknown): SourceRow[] {
  if (Array.isArray(data)) {
    return data.filter((r): r is SourceRow => !!r && typeof r === "object");
  }
  if (data && typeof data === "object" && Array.isArray((data as { rows?: unknown }).rows)) {
    return ((data as { rows: unknown[] }).rows).filter((r): r is SourceRow => !!r && typeof r === "object");
  }
  return [];
}

/* ── Optionales JS anwenden (Sandbox) ────────────────────────────────────── */

/**
 * Führt config.script als Funktion über die Datensätze aus. Der Script-Body
 * ist eine Pfeilfunktion `(rows) => ...`, die in einer neuen vm-Sandbox läuft
 * (kein require, kein process, kein Netz). Fehler oder Nicht-Array → rows.
 * node:vm wird dynamisch (serverseitig) geladen, damit dieser Modul nie in
 * ein Client-Bundle gerät.
 */
export async function applySourceScript(config: SourceConfig, rows: SourceRow[]): Promise<SourceRow[]> {
  const src = (config.script ?? "").trim();
  if (!src) return rows;
  try {
    const { runInNewContext } = await import("node:vm");
    const factory = runInNewContext(`(${src})`, Object.create(null), { timeout: 1_000 }) as (rows: SourceRow[] | unknown[]) => unknown;
    const out = factory(rows);
    return Array.isArray(out) ? out.filter((r: unknown): r is SourceRow => !!r && typeof r === "object") : rows;
  } catch {
    return rows;
  }
}

/* ── Mapping anwenden ────────────────────────────────────────────────────── */

function num(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

/**
 * Wandelt geladene Datensätze einer Quelle über ihr Mapping in Cube-Fakten.
 * pro Measure-Zeile ein Fact; Dimension-Zeilen (type "dims"|"") füllen `dims`.
 */
export function mapRowsToFacts(config: SourceConfig, rows: SourceRow[]): CubeFact[] {
  const mapping = Array.isArray(config.mapping) ? config.mapping : [];
  const dimRows = mapping.filter((m) => !m.type || m.type === "dims" || m.type === "dimension");
  const measureRows = mapping.filter((m) => m.type === "measure" || m.type === "sum" || m.type === "count");

  const facts: CubeFact[] = [];
  for (const row of rows) {
    const dims: Record<string, string> = {};
    for (const m of dimRows) {
      const v = row[m.from];
      if (v !== undefined && v !== null) dims[m.to] = String(v);
    }
    for (const m of measureRows) {
      const value = num(row[m.from]);
      if (value === undefined) continue;
      facts.push({ dims: { ...dims }, measure: m.to, value });
    }
  }
  return facts;
}

/* ── Öffentliche API ─────────────────────────────────────────────────────── */

/**
 * Lädt alle aktiven Quellen, die dem Cube `cubeId` Fakten liefern, und liefert
 * deren kombinierte Fakten. Leer wenn keine passende aktive Quelle existiert
 * oder keine DB konfiguriert ist (dann bleibt der Snapshot die Quelle).
 */
export async function loadSourceFactsForCube(cubeId: string): Promise<CubeFact[]> {
  // Ohne konfigurierte DB gibt es keine Datenquellen → Snapshot bleibt Quelle.
  if (!isDatabaseConfigured()) return [];
  const sources = await listSources();
  const matching = sources.filter((s) => s.enabled && s.config.cube === cubeId);
  // Quellen parallel laden: N Quellen kosten 1 × Timeout, nicht N × Timeout
  // (Reihenfolge bleibt deterministisch via Promise.all).
  const perSource = await Promise.all(
    matching.map(async (source) => {
      const rows = await loadSourceRows(source);
      const mapped = await applySourceScript(source.config, rows);
      return mapRowsToFacts(source.config, mapped);
    }),
  );
  return perSource.flat();
}

/**
 * Sammelt die Quell-Fakten für alle Cube-IDs, die in einem Report-Quelltext
 * via `<QueryCube cube="…" />` verwendet werden – servertig für die RSC-Seiten.
 */
export async function loadSourceFactsForReport(source: string): Promise<Record<string, CubeFact[]>> {
  const cubes = new Set<string>();
  for (const p of queryCubeProps(source)) {
    if (p.cube) cubes.add(p.cube);
  }
  const out: Record<string, CubeFact[]> = {};
  for (const cubeId of cubes) {
    out[cubeId] = await loadSourceFactsForCube(cubeId);
  }
  return out;
}
