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

import type { SourceConnection, FetchedRow, SourceFetchResult } from "@/lib/source-types";

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_PAGES = 20;
/** Summe der Response-Texte über alle Seiten, in Bytes. */
const MAX_RESPONSE_BYTES = 8_000_000;

/* ── Auth ──────────────────────────────────────────────────────────────────── */

/** OAuth2 Client Credentials: holt ein Access-Token vom Token-Endpunkt. */
async function fetchOAuth2Token(
  auth: NonNullable<SourceConnection["auth"]>,
  timeoutMs: number,
): Promise<string | null> {
  if (!auth.tokenUrl || !auth.clientId) return null;
  try {
    const basic = Buffer.from(`${auth.clientId}:${auth.clientSecret ?? ""}`).toString("base64");
    const res = await fetch(auth.tokenUrl, {
      method: "POST",
      headers: {
        authorization: `Basic ${basic}`,
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: "grant_type=client_credentials",
      signal: AbortSignal.timeout(timeoutMs),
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
        const token = await fetchOAuth2Token(auth, timeoutMs);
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

/**
 * Minimales CSV-Parsing (Delimiter, doppelte Quote-Chars, Zeilenumbrüche).
 * Liefert Zeilen als Zell-Matrizen.
 */
export function parseCsv(text: string, opts: { delimiter?: string; quote?: string } = {}): string[][] {
  const delim = opts.delimiter || ",";
  const quote = opts.quote ?? '"';
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === quote) {
        if (text[i + 1] === quote) {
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

/* ── Hauptfunktion ─────────────────────────────────────────────────────────── */

/**
 * Lädt die Daten einer Verbindung – mit Pagination (eazyBI-artig: Seite,
 * Offset+Limit, Nächste-URL, Cursor) und JSON-Datenpfad. Ohne Protokoll wird
 * die URL als Pfad unter public/ behandelt (Demo-/Test-Quellen ohne Netz).
 */
export async function fetchSourceData(conn: SourceConnection | undefined | null): Promise<SourceFetchResult> {
  if (!conn) return { ok: false, error: "Keine Verbindung konfiguriert." };
  const target = (conn.url || conn.baseUrl || "").trim();
  if (!target) return { ok: false, error: "Keine URL angegeben." };

  const method: "GET" | "POST" = conn.method === "POST" ? "POST" : "GET";
  const format: "json" | "csv" = conn.format === "csv" ? "csv" : "json";
  const timeoutMs = Number.isFinite(conn.timeoutMs) ? Math.max(1_000, conn.timeoutMs as number) : DEFAULT_TIMEOUT_MS;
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

  // Lokale Datei unter public/ (ohne Pagination – eine Datei, ein Laden).
  if (!/^https?:\/\//i.test(url)) {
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
      if ((await utf8Bytes(text)) > MAX_RESPONSE_BYTES) {
        return { ok: false, error: "Die Antwort ist zu groß (max. 8 MB).", status: 200, ms: Date.now() - t0, pages: 1 };
      }
      const rows =
        format === "csv"
          ? csvToRows(parseCsv(text, { delimiter: conn.csv?.delimiter, quote: conn.csv?.quote }), conn.csv?.header !== false)
          : jsonToRowsAt(JSON.parse(text), conn.dataPath ?? "");
      const fields = fieldsOfRows(rows);
      return { ok: true, status: 200, ms: Date.now() - t0, rows, fields, sample: rows.slice(0, 5), pages: 1 };
    } catch (e) {
      return { ok: false, error: `Lokale Datei „${fileUrl}“ konnte nicht gelesen werden (${e instanceof Error ? e.message : "Fehler"}).` };
    }
  }

  // http(s): Header zusammenstellen (Auth + eigene Header).
  const headers: Record<string, string> = { accept: format === "csv" ? "text/csv, application/csv" : "application/json" };
  const authRes = await applyAuth(conn, headers, timeoutMs);
  if (!authRes.ok) return { ok: false, error: authRes.error, ms: Date.now() - t0 };
  for (const h of conn.headers ?? []) {
    if (h.name?.trim()) headers[h.name.trim().toLowerCase()] = h.value ?? "";
  }

  let body: string | undefined;
  if (method === "POST") {
    body = (conn.body ?? "").trim() ? conn.body : undefined;
    if (body) headers["content-type"] = headers["content-type"] ?? "application/json";
  }

  // Seiten laden (max. MAX_PAGES, max. MAX_RESPONSE_BYTES Antwort gesamt).
  const allRows: FetchedRow[] = [];
  let lastStatus: number | undefined;
  let lastMs: number | undefined;
  let pages = 0;
  let responseBytes = 0;

  for (let i = 0; i < MAX_PAGES; i++) {
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers,
        // POST-Body gilt für den ersten Request; Folgeseiten werden gefolgt,
        // nicht erneut postet (Cursor/Offset-Verhalten der meisten APIs).
        body: method === "POST" && i === 0 ? body : undefined,
        signal: AbortSignal.timeout(timeoutMs),
        redirect: "follow",
      });
    } catch (e) {
      const msg =
        e instanceof Error && /abort|timeout/i.test(e.name + e.message)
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
    // 8-MB-Limit: Summe der Response-Texte über alle Seiten.
    responseBytes += await utf8Bytes(text);
    if (responseBytes > MAX_RESPONSE_BYTES) {
      return { ok: false, error: "Die Antwort ist zu groß (max. 8 MB).", status: res.status, ms: lastMs, pages: i + 1 };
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
    allRows.push(...rows);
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

  const fields = fieldsOfRows(allRows);
  return {
    ok: true,
    status: lastStatus,
    ms: lastMs ?? Date.now() - t0,
    rows: allRows,
    fields,
    sample: allRows.slice(0, 5),
    pages,
  };
}
