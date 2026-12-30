/**
 * Verbindungsaufbau zu einer Datenquelle: baut aus der (typspezifischen)
 * Verbindungs-Struktur einen Request, lädt die Daten (mit Pagination) und
 * parst sie zu flachen Zeilen. Wird serverseitig vom Importer
 * (source-facts.ts) UND vom Verbindungstest (POST /api/admin/sources/test)
 * verwendet – eine einzige Implementierung für beide Wege.
 *
 * Unterstützt (anlehnend an eazyBI REST-Quellen):
 * - http(s)-URLs (GET/POST, JSON oder CSV) oder lokale Dateien unter public/
 * - Auth: keine, API-Key (Header oder Query-Parameter), Bearer-Token,
 *   Basic, OAuth2 Client Credentials (Token-Endpunkt + Client-ID/Secret)
 * - eigene Header, Query-Parameter, Request-Body (POST), Timeout
 * - Pagination: einmalig, Seiten-Parameter, Offset+Limit, Nächste-URL
 *   (JSON-Pfad oder Link-Header), Cursor
 * - JSON-Datenpfad (Dot-Notation) zum Daten-Array
 * - Legacy-Form alter Quellen (baseUrl/token/username/password) bleibt
 *   lesbar: ohne explizite Auth-Struktur wird Bearer/Basic wie früher erraten.
 */

import { getConfig } from "@/lib/config";
import { safeFetch, SsrfBlockedError, type IpPolicyOptions } from "@/lib/net/safe-fetch";
import type { SourceConnection, FetchedRow, SourceFetchResult } from "@/lib/source-types";
import { isZipBuffer, parseXlsxBuffer } from "./xlsx-parse";

const DEFAULT_TIMEOUT_MS = 10_000;
const PREVIEW_MAX_PAGES = 20;
/** Summe der Response-Texte über alle Seiten im Vorschau-Modus, in Bytes. */
const PREVIEW_MAX_RESPONSE_BYTES = 8_000_000;
const DEFAULT_JIRA_FIELDS =
  "summary,status,priority,issuetype,assignee,reporter,created,updated,resolutiondate,project,labels";

function resolveFetchLimits(mode: "preview" | "sync"): { maxPages: number; maxBytes: number } {
  if (mode === "preview") {
    return { maxPages: PREVIEW_MAX_PAGES, maxBytes: PREVIEW_MAX_RESPONSE_BYTES };
  }
  try {
    const cfg = getConfig();
    return { maxPages: cfg.SOURCE_MAX_PAGES, maxBytes: cfg.SOURCE_MAX_RESPONSE_BYTES };
  } catch {
    return { maxPages: 200, maxBytes: 67_108_864 };
  }
}

function isLocalSourceFileAllowed(): boolean {
  try {
    return getConfig().ALLOW_LOCAL_SOURCE_FILES;
  } catch {
    return process.env.NODE_ENV !== "production";
  }
}

/* ── Auth ──────────────────────────────────────────────────────────────────── */

/** OAuth2 Client Credentials: holt ein Access-Token vom Token-Endpunkt. */
async function fetchOAuth2Token(
  auth: NonNullable<SourceConnection["auth"]>,
  timeoutMs: number,
  policy?: IpPolicyOptions,
): Promise<string | null> {
  if (!auth.tokenUrl || !auth.clientId) return null;
  try {
    const basic = Buffer.from(`${auth.clientId}:${auth.clientSecret ?? ""}`).toString("base64");
    const res = await safeFetch(auth.tokenUrl, {
      method: "POST",
      headers: {
        authorization: `Basic ${basic}`,
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: "grant_type=client_credentials",
      timeoutMs,
      maxResponseBytes: 1_048_576,
      policy,
    });
    if (!res.ok) return null;
    const data = (await res.json().catch(() => null)) as { access_token?: unknown } | null;
    return typeof data?.access_token === "string" && data.access_token ? data.access_token : null;
  } catch {
    return null;
  }
}

/**
 * Legt die Authorization/Key-Header aus der Auth-Struktur an. Legacy: ohne
 * Auth-Struktur werden Bearer/Basic aus den alten Feldern erraten
 * (kompatibel zu alten Quellen).
 */
async function applyAuth(
  conn: SourceConnection,
  headers: Record<string, string>,
  timeoutMs: number,
  policy?: IpPolicyOptions,
): Promise<{ ok: boolean; error?: string }> {
  const auth = conn.auth;
  if (auth) {
    switch (auth.type) {
      case "none":
        // bewusst kein return: Quellen mit Legacy-Feldern (z. B. TiDi)
        // behalten ihr altes Bearer/Basic-Verhalten.
        break;
      case "apikey":
        if (auth.paramName) return { ok: true }; // als Query-Parameter (außen)
        headers[auth.headerName?.trim() || "X-API-Key"] = auth.apiKey ?? "";
        return { ok: true };
      case "bearer":
        headers.authorization = `Bearer ${auth.apiKey ?? ""}`;
        return { ok: true };
      case "basic":
        headers.authorization = `Basic ${Buffer.from(`${auth.username ?? ""}:${auth.password ?? ""}`).toString("base64")}`;
        return { ok: true };
      case "oauth2": {
        const token = await fetchOAuth2Token(auth, timeoutMs, policy);
        if (!token) {
          return { ok: false, error: "OAuth2: Kein Token vom Token-Endpunkt erhalten (Endpoint, Client-ID oder Secret prüfen)." };
        }
        headers.authorization = `Bearer ${token}`;
        return { ok: true };
      }
    }
  }
  if (conn.token) headers.authorization = `Bearer ${conn.token}`;
  else if (conn.username || conn.password) {
    headers.authorization = `Basic ${Buffer.from(`${conn.username ?? ""}:${conn.password ?? ""}`).toString("base64")}`;
  }
  return { ok: true };
}

/* ── Parsing ───────────────────────────────────────────────────────────────── */

/** Byte-Größe einer Zeichenkette in UTF-8 (für das 8-MB-Antwortlimit). */
async function utf8Bytes(text: string): Promise<number> {
  const { Buffer } = await import("node:buffer");
  return Buffer.byteLength(text, "utf8");
}

/** Erkennt automatisch das wahrscheinlichste CSV-Trennzeichen in der Kopfzeile. */
function detectCsvDelimiter(text: string): string {
  const nl = text.indexOf("\n");
  const head = nl >= 0 ? text.slice(0, nl) : text;
  const counts = [",", ";", "\t", "|"].map((d) => ({ d, n: head.split(d).length - 1 }));
  counts.sort((a, b) => b.n - a.n);
  return counts[0] && counts[0].n > 0 ? counts[0].d : ",";
}

/**
 * Minimales CSV-Parsing (Delimiter, doppelte Quote-Chars, Zeilenumbrüche).
 * Liefert Zeilen als Zell-Matrizen. Entfernt führendes UTF-8-BOM.
 */
export function parseCsv(text: string, opts: { delimiter?: string; quote?: string } = {}): string[][] {
  const clean = text.replace(/^\uFEFF/, "");
  const delim = opts.delimiter || detectCsvDelimiter(clean);
  const quote = opts.quote ?? '"';
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i];
    if (inQuotes) {
      if (c === quote) {
        if (clean[i + 1] === quote) {
          field += quote;
          i++;
        } else inQuotes = false;
      } else field += c;
    } else if (c === quote) {
      inQuotes = true;
    } else if (c === delim) {
      row.push(field);
      field = "";
    } else if (c === "\n") {
      row.push(field);
      field = "";
      rows.push(row);
      row = [];
    } else if (c !== "\r") {
      field += c;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => !(r.length === 1 && r[0].trim() === ""));
}

/** CSV-Zellen zu Objekt-Zeilen (Kopfzeile wird zu Feldnamen). */
function csvToRows(cells: string[][], hasHeader: boolean): FetchedRow[] {
  if (cells.length === 0) return [];
  const headers = hasHeader
    ? cells[0].map((h, i) => h.trim() || `col_${i + 1}`)
    : cells[0].map((_, i) => `col_${i + 1}`);
  const dataRows = hasHeader ? cells.slice(1) : cells;
  return dataRows.map((r) => Object.fromEntries(headers.map((h, i) => [h, r[i] ?? ""])));
}

/**
 * JSON-Payload zu Objekt-Zeilen. Ein Array oder { rows: [...] } ergibt eine
 * Zeile pro Element; ein einzelnes JSON-Objekt (kein Array, kein .rows-Array)
 * ist genau eine Zeile (z. B. GET /booking/{id}).
 */
function jsonToRows(data: unknown): FetchedRow[] {
  const arr: unknown[] = Array.isArray(data)
    ? data
    : data && typeof data === "object" && Array.isArray((data as { rows?: unknown }).rows)
      ? ((data as { rows: unknown[] }).rows)
      : data && typeof data === "object"
        ? [data]
        : [];
  return arr
    .filter((r): r is Record<string, unknown> => !!r && typeof r === "object")
    .map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v === null ? "" : String(v)])));
}

/** Feldnamen in Auftrittsreihenfolge (Union über alle Zeilen). */
export function fieldsOfRows(rows: FetchedRow[]): string[] {
  const seen = new Set<string>();
  const fields: string[] = [];
  for (const r of rows) {
    for (const k of Object.keys(r)) {
      if (!seen.has(k)) {
        seen.add(k);
        fields.push(k);
      }
    }
  }
  return fields;
}

/* ── Pagination-/Pfad-Helfer ───────────────────────────────────────────────── */

/** Dot-Pfad in einem Objekt auflösen ("data.issues" → data.issues). */
function resolvePath(data: unknown, path: string): unknown {
  let cur: unknown = data;
  for (const seg of path.split(".").map((s) => s.trim()).filter(Boolean)) {
    if (!cur || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

/** JSON-Payload nach Datenpfad (Dot-Notation) zu Objekt-Zeilen. */
function jsonToRowsAt(data: unknown, dataPath: string): FetchedRow[] {
  const target = dataPath.trim() ? resolvePath(data, dataPath.trim()) : data;
  return jsonToRows(target);
}

/** Query-Parameter in einer http(s)-URL setzen/ersetzen. */
function withUrlParam(url: string, name: string, value: string): string {
  try {
    const u = new URL(url);
    u.searchParams.set(name, value);
    return u.toString();
  } catch {
    return url;
  }
}

/** rel="next"-URL aus einem HTTP-Link-Header extrahieren. */
function linkHeaderNext(header: string | null): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(",")) {
    const m = part.match(/<([^>]+)>\s*;\s*[^>]*rel\s*=\s*"?next"?/i) ?? part.match(/rel\s*=\s*"?next"?\s*;\s*<([^>]+)>/i);
    if (m) return m[1];
  }
  return undefined;
}

/* ── Jira & Excel Spezial-Fetcher ─────────────────────────────────────────── */

/** Extrahiert einen lesbaren Skalarwert aus einem verschachtelten Jira-Feldobjekt. */
function jiraScalar(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) {
    return v.map(jiraScalar).filter(Boolean).join(", ");
  }
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    if (typeof o.displayName === "string") return o.displayName;
    if (typeof o.name === "string") return o.name;
    if (typeof o.value === "string") return o.value;
    if (typeof o.key === "string") return o.key;
    if (typeof o.emailAddress === "string") return o.emailAddress;
    return JSON.stringify(o);
  }
  return String(v);
}

/** Flacht ein einzelnes Jira-Issue (`{ id, key, fields: { ... } }`) in eine flache OLAP-Zeile ab. */
function flattenJiraIssue(issue: Record<string, unknown>): FetchedRow {
  const row: FetchedRow = {};
  if (issue.key !== undefined) row.key = jiraScalar(issue.key);
  if (issue.id !== undefined) row.id = jiraScalar(issue.id);

  const fields =
    issue.fields && typeof issue.fields === "object" && !Array.isArray(issue.fields)
      ? (issue.fields as Record<string, unknown>)
      : issue;

  for (const [k, v] of Object.entries(fields)) {
    if (k === "status" && v && typeof v === "object") {
      const st = v as Record<string, unknown>;
      row.status = jiraScalar(st.name);
      if (st.statusCategory && typeof st.statusCategory === "object") {
        row.statusCategory = jiraScalar((st.statusCategory as Record<string, unknown>).name);
      }
      continue;
    }
    if (k === "project" && v && typeof v === "object") {
      const pr = v as Record<string, unknown>;
      row.project = jiraScalar(pr.key ?? pr.name);
      if (pr.name) row.projectName = jiraScalar(pr.name);
      continue;
    }
    row[k] = jiraScalar(v);
  }
  return row;
}

/** Lädt Vorgänge aus Jira Cloud (API v3 `/rest/api/3/search/jql`) oder Jira Server/DC (API v2 `/rest/api/2/search`). */
async function fetchJiraSourceData(
  conn: SourceConnection,
  opts?: FetchSourceOptions,
): Promise<SourceFetchResult> {
  const t0 = Date.now();
  const rawBase = (conn.url || conn.baseUrl || "").trim();
  if (!rawBase) return { ok: false, error: "Keine Jira-Server-URL angegeben." };
  if (!/^https?:\/\//i.test(rawBase)) {
    return { ok: false, error: "Die Jira-URL muss mit http:// oder https:// beginnen." };
  }

  const jira = conn.jira ?? {};
  const apiVersion: "3" | "2" = jira.apiVersion === "2" ? "2" : "3";
  const maxResults = Math.min(100, Math.max(1, jira.maxResults ?? 100));
  const baseJql = (jira.jql ?? "").trim();
  const jql = opts?.watermark
    ? baseJql
      ? `(${baseJql}) AND updated >= "${opts.watermark.replace(/"/g, "")}"`
      : `updated >= "${opts.watermark.replace(/"/g, "")}"`
    : baseJql;
  const fields = (jira.fields ?? "").trim() || DEFAULT_JIRA_FIELDS;
  const timeoutMs = Number.isFinite(conn.timeoutMs) ? Math.max(1_000, conn.timeoutMs!) : 20_000;
  const { maxPages, maxBytes } = resolveFetchLimits(opts?.mode ?? "preview");

  const baseEndpoint = /\/rest\/api\/\d+\/search/i.test(rawBase)
    ? rawBase
    : `${rawBase.replace(/\/+$/, "")}/rest/api/${apiVersion}/${apiVersion === "3" ? "search/jql" : "search"}`;

  const headers: Record<string, string> = { accept: "application/json" };
  const authRes = await applyAuth(conn, headers, timeoutMs, opts?.policy);
  if (!authRes.ok) return { ok: false, error: authRes.error, ms: Date.now() - t0 };
  for (const h of conn.headers ?? []) {
    if (h.name?.trim()) headers[h.name.trim().toLowerCase()] = h.value ?? "";
  }

  const allRows: FetchedRow[] = [];
  const sampleRows: FetchedRow[] = [];
  const seenFields: string[] = [];
  const seenFieldSet = new Set<string>();
  let totalRowCount = 0;
  let pages = 0;
  let lastStatus: number | undefined;
  let nextPageToken: string | undefined;
  let startAt = 0;
  let totalBytes = 0;

  for (let i = 0; i < maxPages; i++) {
    let pageUrl: URL;
    try {
      pageUrl = new URL(baseEndpoint);
    } catch {
      return { ok: false, error: "Ungültige Jira-URL.", ms: Date.now() - t0 };
    }
    if (jql) pageUrl.searchParams.set("jql", jql);
    pageUrl.searchParams.set("fields", fields);
    pageUrl.searchParams.set("maxResults", String(maxResults));
    if (apiVersion === "3") {
      if (nextPageToken) pageUrl.searchParams.set("nextPageToken", nextPageToken);
    } else if (startAt > 0) {
      pageUrl.searchParams.set("startAt", String(startAt));
    }

    let res: Awaited<ReturnType<typeof safeFetch>>;
    try {
      res = await safeFetch(pageUrl.toString(), {
        method: "GET",
        headers,
        timeoutMs,
        maxResponseBytes: maxBytes,
        policy: opts?.policy,
      });
    } catch (e) {
      if (e instanceof SsrfBlockedError) {
        return { ok: false, error: e.message, ms: Date.now() - t0, pages };
      }
      const msg =
        e instanceof Error && /abort|timeout|Zeitüberschreitung/i.test(e.name + e.message)
          ? `Zeitüberschreitung nach ${timeoutMs} ms.`
          : `Keine Verbindung zu Jira (${e instanceof Error ? e.message : String(e)}).`;
      return { ok: false, error: msg, ms: Date.now() - t0, pages };
    }

    lastStatus = res.status;
    if (!res.ok) {
      const detail = (await res.text().catch(() => "")).slice(0, 200).trim();
      return {
        ok: false,
        error: `Jira antwortete mit HTTP ${res.status}${detail ? ` (${detail})` : ""}.`,
        status: res.status,
        ms: Date.now() - t0,
        pages,
      };
    }

    const text = await res.text();
    totalBytes += await utf8Bytes(text);
    if (totalBytes > maxBytes) {
      return {
        ok: false,
        error: `Die Jira-Antwort ist zu groß (max. ${Math.round(maxBytes / (1024 * 1024))} MB).`,
        status: res.status,
        ms: Date.now() - t0,
        pages: i + 1,
      };
    }

    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return {
        ok: false,
        error: "Jira-Antwort ist kein gültiges JSON (URL, Auth und API-Version prüfen).",
        status: res.status,
        ms: Date.now() - t0,
        pages,
      };
    }

    const issues = Array.isArray(payload.issues) ? payload.issues : [];
    const pageRows: FetchedRow[] = [];
    for (const issue of issues) {
      if (issue && typeof issue === "object" && !Array.isArray(issue)) {
        const flat = flattenJiraIssue(issue as Record<string, unknown>);
        pageRows.push(flat);
        for (const k of Object.keys(flat)) {
          if (!seenFieldSet.has(k)) {
            seenFieldSet.add(k);
            seenFields.push(k);
          }
        }
        if (sampleRows.length < 5) sampleRows.push(flat);
      }
    }
    totalRowCount += pageRows.length;
    if (opts?.onBatch && pageRows.length > 0) {
      await opts.onBatch(pageRows, seenFields);
    } else {
      allRows.push(...pageRows);
    }
    pages = i + 1;

    if (apiVersion === "3") {
      const token = typeof payload.nextPageToken === "string" && payload.nextPageToken ? payload.nextPageToken : undefined;
      if (!token || payload.isLast === true || issues.length === 0) break;
      nextPageToken = token;
    } else {
      const total = typeof payload.total === "number" ? payload.total : 0;
      startAt += issues.length;
      if (issues.length === 0 || (total > 0 && startAt >= total) || issues.length < maxResults) break;
    }
  }

  return {
    ok: true,
    status: lastStatus ?? 200,
    ms: Date.now() - t0,
    rows: opts?.onBatch ? [] : allRows,
    rowCount: totalRowCount,
    fields: seenFields,
    sample: sampleRows,
    pages,
  };
}

/** Lädt eine native Excel-Arbeitsmappe (`.xlsx`) per HTTP(S) oder lokal unter `public/` (mit CSV-Fallback). */
async function fetchExcelSourceData(
  conn: SourceConnection,
  opts?: FetchSourceOptions,
): Promise<SourceFetchResult> {
  const t0 = Date.now();
  const target = (conn.url || conn.baseUrl || "").trim();
  if (!target) return { ok: false, error: "Keine Datei-URL angegeben." };
  const timeoutMs = Number.isFinite(conn.timeoutMs) ? Math.max(1_000, conn.timeoutMs!) : 20_000;
  const { maxBytes } = resolveFetchLimits(opts?.mode ?? "preview");
  const excelMaxBytes = Math.max(maxBytes, 16_000_000);

  let buf: Buffer;
  let status = 200;

  if (!/^https?:\/\//i.test(target)) {
    if (!isLocalSourceFileAllowed()) {
      return { ok: false, error: "Lokale Dateiquellen unter public/ sind im Produktivbetrieb deaktiviert." };
    }
    const { readFile } = await import("node:fs/promises");
    const { resolve, sep } = await import("node:path");
    const publicDir = resolve(process.cwd(), "public");
    const local = target.replace(/^\/+/, "").split("?")[0] ?? "";
    const fileTarget = resolve(publicDir, local);
    if (fileTarget !== publicDir && !fileTarget.startsWith(publicDir + sep)) {
      return { ok: false, error: "Der lokale Pfad muss innerhalb von public/ liegen." };
    }
    try {
      buf = await readFile(fileTarget);
    } catch (e) {
      return {
        ok: false,
        error: `Lokale Excel-Datei „${local}“ konnte nicht gelesen werden (${e instanceof Error ? e.message : "Fehler"}).`,
        ms: Date.now() - t0,
      };
    }
  } else {
    const headers: Record<string, string> = {
      accept: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet, application/octet-stream, text/csv, */*",
    };
    const authRes = await applyAuth(conn, headers, timeoutMs, opts?.policy);
    if (!authRes.ok) return { ok: false, error: authRes.error, ms: Date.now() - t0 };
    for (const h of conn.headers ?? []) {
      if (h.name?.trim()) headers[h.name.trim().toLowerCase()] = h.value ?? "";
    }
    let res: Awaited<ReturnType<typeof safeFetch>>;
    try {
      res = await safeFetch(target, {
        method: "GET",
        headers,
        timeoutMs,
        maxResponseBytes: excelMaxBytes,
        policy: opts?.policy,
      });
    } catch (e) {
      if (e instanceof SsrfBlockedError) {
        return { ok: false, error: e.message, ms: Date.now() - t0 };
      }
      const msg =
        e instanceof Error && /abort|timeout|Zeitüberschreitung/i.test(e.name + e.message)
          ? `Zeitüberschreitung nach ${timeoutMs} ms.`
          : `Keine Verbindung zum Endpunkt (${e instanceof Error ? e.message : String(e)}).`;
      return { ok: false, error: msg, ms: Date.now() - t0 };
    }
    status = res.status;
    if (!res.ok) {
      return {
        ok: false,
        error: `Der Endpunkt antwortet mit HTTP ${res.status} ${res.statusText}`.trim(),
        status: res.status,
        ms: Date.now() - t0,
      };
    }
    buf = await res.buffer();
  }

  if (buf.byteLength > excelMaxBytes) {
    return {
      ok: false,
      error: `Die Excel-Datei ist zu groß (max. ${Math.round(excelMaxBytes / (1024 * 1024))} MB).`,
      status,
      ms: Date.now() - t0,
    };
  }

  try {
    if (isZipBuffer(buf)) {
      const parsed = parseXlsxBuffer(buf, {
        sheet: conn.excel?.sheet,
        header: conn.excel?.header !== false,
      });
      const fields = fieldsOfRows(parsed.rows);
      return {
        ok: true,
        status,
        ms: Date.now() - t0,
        rows: parsed.rows,
        fields,
        sample: parsed.rows.slice(0, 5),
        pages: 1,
      };
    }
    // Fallback: if the endpoint served CSV/TSV text instead of binary .xlsx
    const text = buf.toString("utf8");
    const rows = csvToRows(parseCsv(text), conn.excel?.header !== false);
    const fields = fieldsOfRows(rows);
    return {
      ok: true,
      status,
      ms: Date.now() - t0,
      rows,
      fields,
      sample: rows.slice(0, 5),
      pages: 1,
    };
  } catch (e) {
    return {
      ok: false,
      error: e instanceof Error ? e.message : "Excel-Datei konnte nicht geparst werden.",
      status,
      ms: Date.now() - t0,
    };
  }
}

/* ── Hauptfunktion ─────────────────────────────────────────────────────────── */

export type FetchSourceOptions = {
  /** `"preview"` caps pages/bytes for fast UI tests; `"sync"` uses production limits from config. */
  mode?: "preview" | "sync";
  /** Streaming callback invoked per fetched page so sync runs never buffer huge datasets in RAM. */
  onBatch?: (rows: FetchedRow[], fields: string[]) => Promise<void>;
  /** Optional incremental watermark timestamp (`YYYY-MM-DD HH:MM` or ISO) for incremental pulls. */
  watermark?: string;
  /** Optional SSRF/IP policy override (used in security checks & custom egress rules). */
  policy?: IpPolicyOptions;
  /** MCP only: override hybrid refresh mode (`"llm"` runs prompt discovery; `"recipe"` replays saved tool calls). */
  forceMcpMode?: "llm" | "recipe";
  /** MCP only: existing cube column names so LLM refreshes keep schema stable. */
  expectedColumns?: string[];
  /** MCP only: reference date `"YYYY-MM-DD"` for `{{today}}` recipe templates. */
  today?: string;
};

/**
 * Lädt die Daten einer Verbindung – REST/CSV mit Pagination, Jira (Cloud v3 /
 * Server v2), native Excel (.xlsx), lokale Datei unter public/, oder
 * prompt-gesteuerter MCP-Server (Hybrid: Rezept-Replay oder LLM-Extraktion).
 */
export async function fetchSourceData(
  conn: SourceConnection | undefined | null,
  opts?: FetchSourceOptions,
): Promise<SourceFetchResult> {
  if (!conn) return { ok: false, error: "Keine Verbindung konfiguriert." };
  if (conn.db) {
    const { fetchDbSourceData } = await import("./db-fetch");
    return fetchDbSourceData(conn.db, {
      mode: opts?.mode,
      timeoutMs: conn.timeoutMs,
      onBatch: opts?.onBatch,
      policy: opts?.policy,
    });
  }
  if (typeof conn.sql === "string" && conn.sql.trim()) {
    const t0 = Date.now();
    const { executeSqlForViewer } = await import("@/lib/sql/execute");
    const exec = await executeSqlForViewer(
      { sub: "system-sql-dataset", role: "admin", teams: [], memberships: [] },
      conn.sql,
      { skipRateLimit: true, label: "SQL Dataset" },
    );
    if (!exec.ok) {
      return { ok: false, error: exec.error, ms: Date.now() - t0 };
    }
    const fields = exec.columns.map((c, idx) => c.name || `col_${idx + 1}`);
    const rows: FetchedRow[] = exec.rows.map((r) => {
      const obj: FetchedRow = {};
      for (let i = 0; i < fields.length; i++) {
        const v = r[i];
        obj[fields[i]!] = v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
      }
      return obj;
    });
    return {
      ok: true,
      status: 200,
      ms: Math.round(exec.stats.elapsedMs || Date.now() - t0),
      rows,
      fields,
      sample: rows.slice(0, 5),
      pages: 1,
    };
  }
  if (conn.mcp) {
    const { fetchMcpSourceData } = await import("./mcp-fetch");
    return fetchMcpSourceData(conn, {
      forceMode: opts?.forceMcpMode,
      expectedColumns: opts?.expectedColumns,
      today: opts?.today,
    });
  }
  if (conn.jira) {
    return fetchJiraSourceData(conn, opts);
  }
  const target = (conn.url || conn.baseUrl || "").trim();
  if (!target) return { ok: false, error: "Keine URL angegeben." };

  const cleanTargetPath = target.split("?")[0]?.toLowerCase() ?? "";
  if (conn.excel || cleanTargetPath.endsWith(".xlsx")) {
    return fetchExcelSourceData(conn, opts);
  }

  const method: "GET" | "POST" = conn.method === "POST" ? "POST" : "GET";
  const format: "json" | "csv" =
    conn.format === "csv" || Boolean(conn.csv) || cleanTargetPath.endsWith(".csv") || cleanTargetPath.endsWith(".tsv")
      ? "csv"
      : "json";
  const timeoutMs = Number.isFinite(conn.timeoutMs) ? Math.max(1_000, conn.timeoutMs as number) : DEFAULT_TIMEOUT_MS;
  const { maxPages, maxBytes } = resolveFetchLimits(opts?.mode ?? "preview");
  const pag = conn.pagination ?? { mode: "none" as const };
  const pageSize = Number.isFinite(pag.limit) && (pag.limit as number) > 0 ? (pag.limit as number) : 100;

  // Query-Parameter (+ API-Key als Parameter) anhängen.
  const params = (conn.params ?? []).filter((p) => p.name?.trim());
  if (conn.auth?.type === "apikey" && conn.auth.paramName?.trim() && (conn.auth.apiKey ?? "").trim()) {
    params.push({ name: conn.auth.paramName.trim(), value: conn.auth.apiKey ?? "" });
  }
  let url = target;
  if (params.length > 0) {
    const q = params.map((p) => `${encodeURIComponent(p.name.trim())}=${encodeURIComponent(p.value ?? "")}`).join("&");
    url += (url.includes("?") ? "&" : "?") + q;
  }

  const t0 = Date.now();

  // Lokale Datei unter public/ (ohne Pagination – eine Datei, ein Laden; in Prod standardmäßig gesperrt).
  if (!/^https?:\/\//i.test(url)) {
    if (!isLocalSourceFileAllowed()) {
      return { ok: false, error: "Lokale Dateiquellen unter public/ sind im Produktivbetrieb deaktiviert." };
    }
    const { readFile } = await import("node:fs/promises");
    const { resolve, sep } = await import("node:path");
    const publicDir = resolve(process.cwd(), "public");
    const local = target.replace(/^\/+/, "");
    const fileUrl = local.includes("?") ? local.split("?")[0] : local;
    const fileTarget = resolve(publicDir, fileUrl);
    if (fileTarget !== publicDir && !fileTarget.startsWith(publicDir + sep)) {
      return { ok: false, error: "Der lokale Pfad muss innerhalb von public/ liegen." };
    }
    try {
      const text = await readFile(fileTarget, "utf8");
      if ((await utf8Bytes(text)) > maxBytes) {
        return {
          ok: false,
          error: `Die Antwort ist zu groß (max. ${Math.round(maxBytes / (1024 * 1024))} MB).`,
          status: 200,
          ms: Date.now() - t0,
          pages: 1,
        };
      }
      const rows =
        format === "csv"
          ? csvToRows(parseCsv(text, { delimiter: conn.csv?.delimiter, quote: conn.csv?.quote }), conn.csv?.header !== false)
          : jsonToRowsAt(JSON.parse(text), conn.dataPath ?? "");
      const fields = fieldsOfRows(rows);
      if (opts?.onBatch && rows.length > 0) {
        await opts.onBatch(rows, fields);
      }
      return {
        ok: true,
        status: 200,
        ms: Date.now() - t0,
        rows: opts?.onBatch ? [] : rows,
        rowCount: rows.length,
        fields,
        sample: rows.slice(0, 5),
        pages: 1,
      };
    } catch (e) {
      return { ok: false, error: `Lokale Datei „${fileUrl}“ konnte nicht gelesen werden (${e instanceof Error ? e.message : "Fehler"}).` };
    }
  }

  // http(s): Header zusammenstellen (Auth + eigene Header).
  const headers: Record<string, string> = { accept: format === "csv" ? "text/csv, application/csv" : "application/json" };
  const authRes = await applyAuth(conn, headers, timeoutMs, opts?.policy);
  if (!authRes.ok) return { ok: false, error: authRes.error, ms: Date.now() - t0 };
  for (const h of conn.headers ?? []) {
    if (h.name?.trim()) headers[h.name.trim().toLowerCase()] = h.value ?? "";
  }

  let body: string | undefined;
  if (method === "POST") {
    body = (conn.body ?? "").trim() ? conn.body : undefined;
    if (body) headers["content-type"] = headers["content-type"] ?? "application/json";
  }

  // Seiten laden (max. maxPages, max. maxBytes Antwort gesamt), SSRF-geschützt über safeFetch.
  const allRows: FetchedRow[] = [];
  const sampleRows: FetchedRow[] = [];
  const seenFields: string[] = [];
  const seenFieldSet = new Set<string>();
  let totalRowCount = 0;
  let lastStatus: number | undefined;
  let lastMs: number | undefined;
  let pages = 0;
  let responseBytes = 0;

  for (let i = 0; i < maxPages; i++) {
    let res: Awaited<ReturnType<typeof safeFetch>>;
    try {
      res = await safeFetch(url, {
        method,
        headers,
        // POST-Body gilt für den ersten Request; Folgeseiten werden gefolgt,
        // nicht erneut postet (Cursor/Offset-Verhalten der meisten APIs).
        body: method === "POST" && i === 0 ? body : undefined,
        timeoutMs,
        maxResponseBytes: maxBytes,
        policy: opts?.policy,
      });
    } catch (e) {
      if (e instanceof SsrfBlockedError) {
        return { ok: false, error: e.message, ms: Date.now() - t0, pages };
      }
      const msg =
        e instanceof Error && /abort|timeout|Zeitüberschreitung/i.test(e.name + e.message)
          ? `Zeitüberschreitung nach ${timeoutMs} ms.`
          : `Keine Verbindung zum Endpunkt (${e instanceof Error ? e.message : String(e)}).`;
      return { ok: false, error: msg, ms: Date.now() - t0, pages };
    }
    lastStatus = res.status;
    lastMs = Date.now() - t0;
    if (!res.ok) {
      return { ok: false, error: `Der Endpunkt antwortet mit HTTP ${res.status} ${res.statusText}`.trim(), status: res.status, ms: lastMs, pages };
    }

    const text = await res.text();
    responseBytes += await utf8Bytes(text);
    if (responseBytes > maxBytes) {
      return {
        ok: false,
        error: `Die Antwort ist zu groß (max. ${Math.round(maxBytes / (1024 * 1024))} MB).`,
        status: res.status,
        ms: lastMs,
        pages: i + 1,
      };
    }
    let rows: FetchedRow[];
    let json: unknown = undefined;
    try {
      if (format === "csv") {
        rows = csvToRows(parseCsv(text, { delimiter: conn.csv?.delimiter, quote: conn.csv?.quote }), conn.csv?.header !== false);
      } else {
        json = JSON.parse(text);
        rows = jsonToRowsAt(json, conn.dataPath ?? "");
      }
    } catch {
      return {
        ok: false,
        error:
          format === "csv"
            ? "Antwort konnte nicht als CSV gelesen werden."
            : "Antwort ist kein gültiges JSON (Format- und Datenpfad-Einstellung prüfen).",
        status: res.status,
        ms: lastMs,
        pages,
      };
    }
    for (const r of rows) {
      for (const k of Object.keys(r)) {
        if (!seenFieldSet.has(k)) {
          seenFieldSet.add(k);
          seenFields.push(k);
        }
      }
      if (sampleRows.length < 5) sampleRows.push(r);
    }
    totalRowCount += rows.length;
    if (opts?.onBatch && rows.length > 0) {
      await opts.onBatch(rows, seenFields);
    } else {
      allRows.push(...rows);
    }
    pages = i + 1;

    // Nächstes Page-URL bestimmen (bzw. anhalten).
    let next: string | undefined;
    let stop = false;
    switch (pag.mode) {
      case "page":
        if (rows.length < pageSize) stop = true;
        else next = withUrlParam(url, pag.param?.trim() || "page", String(i + 2));
        break;
      case "offset":
        if (rows.length === 0) stop = true;
        else {
          next = withUrlParam(
            withUrlParam(url, pag.offsetParam?.trim() || "offset", String((i + 1) * pageSize)),
            pag.limitParam?.trim() || "limit",
            String(pageSize),
          );
        }
        break;
      case "nexturl": {
        const fromPath = pag.path?.trim() ? resolvePath(json, pag.path.trim()) : undefined;
        const nextVal = typeof fromPath === "string" && fromPath ? fromPath : linkHeaderNext(res.headers.get("link"));
        stop = !nextVal;
        next = nextVal;
        break;
      }
      case "cursor": {
        const cur = pag.path?.trim() ? resolvePath(json, pag.path.trim()) : undefined;
        stop = cur === undefined || cur === null || cur === "";
        next = stop ? undefined : withUrlParam(url, pag.param?.trim() || "cursor", String(cur));
        break;
      }
      default:
        stop = true;
    }
    if (stop || next === undefined || next === url) break;
    url = next;
  }

  return {
    ok: true,
    status: lastStatus,
    ms: lastMs ?? Date.now() - t0,
    rows: opts?.onBatch ? [] : allRows,
    rowCount: totalRowCount,
    fields: seenFields,
    sample: sampleRows,
    pages,
  };
}
