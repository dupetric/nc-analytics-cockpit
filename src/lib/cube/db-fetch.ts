import "server-only";
import dns from "node:dns/promises";
import type { LookupAddress } from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { createClient } from "@clickhouse/client";
import { Client as PgClient } from "pg";
import { getConfig } from "@/lib/config";
import {
  checkResolvedIp,
  defaultOutboundPolicy,
  SsrfBlockedError,
  type IpPolicyOptions,
} from "@/lib/net/safe-fetch";
import { validateSqlQuery, type SqlValidationResult } from "@/lib/sql/guard";
import type { DbDialect, DbSourceConfig, FetchedRow, SourceFetchResult } from "@/lib/source-types";

const DEFAULT_DB_TIMEOUT_MS = 15_000;
const PREVIEW_MAX_ROWS = 500;
const DEFAULT_SYNC_MAX_ROWS = 100_000;
const PG_CURSOR_BATCH_SIZE = 5_000;

const ALWAYS_BLOCKED_DB_HOSTS = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "instance-data",
]);

/**
 * PostgreSQL-specific dangerous functions (sleep / filesystem / OS / dblink / large objects)
 * blocked at the lexical layer in addition to `BEGIN TRANSACTION READ ONLY`.
 */
const PG_BLOCKED_FUNCTIONS = new Set([
  "pg_sleep",
  "pg_sleep_for",
  "pg_sleep_until",
  "pg_read_file",
  "pg_read_binary_file",
  "pg_ls_dir",
  "pg_ls_waldir",
  "pg_ls_logdir",
  "pg_ls_tmpdir",
  "pg_ls_archive_statusdir",
  "pg_stat_file",
  "pg_stat_activity",
  "pg_terminate_backend",
  "pg_cancel_backend",
  "pg_reload_conf",
  "pg_rotate_logfile",
  "pg_export_snapshot",
  "pg_import_system_collations",
  "dblink",
  "dblink_exec",
  "dblink_connect",
  "dblink_connect_u",
  "dblink_open",
  "dblink_fetch",
  "dblink_close",
  "dblink_disconnect",
  "dblink_send_query",
  "dblink_get_result",
  "lo_import",
  "lo_export",
  "lo_get",
  "lo_put",
  "lo_create",
  "lo_unlink",
  "query_to_xml",
  "query_to_xml_and_xmlschema",
  "table_to_xml",
  "cursor_to_xml",
]);

/** PostgreSQL sensitive system views/tables blocked even without function call syntax. */
const PG_BLOCKED_RELATIONS = new Set([
  "pg_stat_activity",
  "pg_shadow",
  "pg_authid",
]);

/** Mutating / DDL keywords blocked outside string literals and quoted identifiers. */
const BLOCKED_MUTATION_KEYWORDS = new Set([
  "INSERT",
  "UPDATE",
  "DELETE",
  "DROP",
  "CREATE",
  "ALTER",
  "TRUNCATE",
  "GRANT",
  "REVOKE",
  "MERGE",
  "COPY",
  "VACUUM",
  "LOCK",
  "PREPARE",
  "EXECUTE",
  "DEALLOCATE",
]);

type DbToken =
  | { kind: "word"; value: string; upper: string }
  | { kind: "quoted"; value: string }
  | { kind: "string"; value: string }
  | { kind: "punct"; value: string };

function isDbIdentChar(ch: string): boolean {
  return (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9") || ch === "_";
}

function unquoteDbIdentifier(quoted: string): string {
  if (quoted.length < 2) return "";
  const quote = quoted[0]!;
  const inner = quoted.slice(1, -1);
  if (quote === '"') return inner.replace(/""/g, '"').replace(/\\"/g, '"');
  if (quote === "`") return inner.replace(/``/g, "`").replace(/\\`/g, "`");
  return inner;
}

/**
 * Dialect-aware SQL tokenizer handling single-quoted strings (with PostgreSQL
 * `standard_conforming_strings=on` vs `E'...'`), dollar-quoted strings
 * (`$$...$$`, `$tag$...$tag$`), quoted identifiers, `--` line comments, and
 * nested `/* ... *\/` block comments.
 */
function tokenizeDbSql(
  src: string,
  dialect: DbDialect,
): { ok: true; tokens: DbToken[] } | { ok: false; error: string } {
  const tokens: DbToken[] = [];
  const n = src.length;
  let i = 0;

  while (i < n) {
    const ch = src[i]!;
    if (ch <= " ") {
      i += 1;
      continue;
    }

    // Line comment: `-- ...`
    if ((ch === "-" && src[i + 1] === "-") || (dialect === "clickhouse" && ch === "#")) {
      i += ch === "-" ? 2 : 1;
      while (i < n && src[i] !== "\n") i += 1;
      continue;
    }

    // Block comment: `/* ... */` (supports nesting)
    if (ch === "/" && src[i + 1] === "*") {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (src[i] === "/" && src[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (src[i] === "*" && src[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      if (depth > 0) return { ok: false, error: "Nicht geschlossener SQL-Kommentar (/* … */)." };
      continue;
    }

    // Single-quoted string literal
    // PostgreSQL standard_conforming_strings=on: `\'` does NOT escape unless prefixed with E'...'
    if (ch === "'") {
      const start = i;
      const isPgEscaped =
        dialect === "postgres" &&
        i > 0 &&
        (src[i - 1] === "e" || src[i - 1] === "E") &&
        (i === 1 || !isDbIdentChar(src[i - 2]!));
      const allowBackslash = dialect === "clickhouse" || isPgEscaped;
      i += 1;
      let closed = false;
      while (i < n) {
        if (allowBackslash && src[i] === "\\" && i + 1 < n) {
          i += 2;
          continue;
        }
        if (src[i] === "'") {
          if (src[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) return { ok: false, error: "Nicht geschlossenes String-Literal in SQL." };
      tokens.push({ kind: "string", value: src.slice(start, i) });
      continue;
    }

    // PostgreSQL dollar-quoted string (`$$...$$` or `$tag$...$tag$`)
    if (dialect === "postgres" && ch === "$") {
      const tagMatch = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(src.slice(i));
      if (tagMatch) {
        const tag = tagMatch[0];
        const endIdx = src.indexOf(tag, i + tag.length);
        if (endIdx === -1) {
          return { ok: false, error: `Nicht geschlossenes Dollar-String-Literal (${tag}) in SQL.` };
        }
        const closePos = endIdx + tag.length;
        tokens.push({ kind: "string", value: src.slice(i, closePos) });
        i = closePos;
        continue;
      }
    }

    // Quoted identifiers (`"` or `` ` ``)
    if (ch === '"' || ch === "`") {
      const quote = ch;
      const start = i;
      i += 1;
      let closed = false;
      while (i < n) {
        if (dialect === "clickhouse" && src[i] === "\\" && i + 1 < n) {
          i += 2;
          continue;
        }
        if (src[i] === quote) {
          if (src[i + 1] === quote) {
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) return { ok: false, error: `Nicht geschlossener Bezeichner (${quote}…${quote}) in SQL.` };
      tokens.push({ kind: "quoted", value: src.slice(start, i) });
      continue;
    }

    // Word / identifier / keyword
    if ((ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || ch === "_") {
      const start = i;
      i += 1;
      while (i < n) {
        const c = src[i]!;
        if ((c >= "A" && c <= "Z") || (c >= "a" && c <= "z") || (c >= "0" && c <= "9") || c === "_") {
          i += 1;
        } else {
          break;
        }
      }
      const value = src.slice(start, i);
      tokens.push({ kind: "word", value, upper: value.toUpperCase() });
      continue;
    }

    if (ch === "(" || ch === ")" || ch === ";" || ch === "." || ch === ",") {
      tokens.push({ kind: "punct", value: ch });
      i += 1;
      continue;
    }

    i += 1;
  }

  return { ok: true, tokens };
}

/**
 * Validates SQL for external DB connectors (`postgres` | `clickhouse`).
 * Runs `validateSqlQuery` first (SELECT/WITH only, single-statement, no ClickHouse
 * SSRF/system functions or inline FORMAT/SETTINGS), plus PostgreSQL-specific
 * dangerous-function (incl. quoted identifiers), `SELECT ... INTO`, and DML/DDL-in-CTE guards.
 */
export function validateDbSql(rawSql: string, dialect: DbDialect): SqlValidationResult {
  const base = validateSqlQuery(rawSql, { dialect });
  if (!base.ok) return base;

  const lexed = tokenizeDbSql(base.sql, dialect);
  if (!lexed.ok) return lexed;
  const { tokens } = lexed;
  if (tokens.length === 0) {
    return { ok: false, error: "Bitte gib eine SELECT-Abfrage ein." };
  }

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    const next = tokens[i + 1];
    if (tok.kind === "punct" && tok.value === ";") {
      return {
        ok: false,
        error: "Es ist immer nur eine einzelne SQL-Anweisung erlaubt (kein Semikolon zwischen Abfragen).",
      };
    }
    if (tok.kind !== "word" && tok.kind !== "quoted") continue;

    const ident = tok.kind === "word" ? tok.value : unquoteDbIdentifier(tok.value);
    const lower = ident.toLowerCase();

    // Keyword checks only apply to unquoted SQL words so `"update"` or `"into"` columns stay valid
    if (tok.kind === "word") {
      // Block DML/DDL keywords anywhere outside strings/quoted identifiers (e.g. writable CTEs)
      if (BLOCKED_MUTATION_KEYWORDS.has(tok.upper)) {
        return {
          ok: false,
          error: `Das Schlüsselwort „${tok.upper}“ ist in lesenden Datenbankabfragen nicht erlaubt.`,
        };
      }
      if (dialect === "postgres" && tok.upper === "INTO") {
        return {
          ok: false,
          error: "„SELECT … INTO“ ist in lesenden Datenbankabfragen nicht erlaubt.",
        };
      }
    }

    if (dialect === "postgres") {
      // Block dangerous PostgreSQL functions (unquoted or quoted, incl. `pg_catalog."pg_sleep"(`)
      if (next?.kind === "punct" && next.value === "(" && PG_BLOCKED_FUNCTIONS.has(lower)) {
        return {
          ok: false,
          error: `Die PostgreSQL-Funktion „${ident}()“ ist aus Sicherheitsgründen gesperrt.`,
        };
      }
      // Block sensitive PostgreSQL system relations (unquoted or quoted, e.g. `FROM "pg_stat_activity"`)
      if (PG_BLOCKED_RELATIONS.has(lower)) {
        return {
          ok: false,
          error: `Zugriff auf die Systemansicht „${ident}“ ist aus Sicherheitsgründen gesperrt.`,
        };
      }
    }
  }

  return base;
}

export type ResolvedDbEndpoint = {
  host: string;
  pinnedIp: string;
  family: 4 | 6;
};

/**
 * Resolves `rawHost` via DNS once, verifies EVERY returned IP against
 * `checkResolvedIp(ip, host, policy)`, and returns the pinned IP to prevent
 * DNS-rebinding TOCTOU attacks.
 */
export async function resolveAndPinHost(
  rawHost: string,
  policyOverrides?: IpPolicyOptions,
): Promise<ResolvedDbEndpoint> {
  const policy = defaultOutboundPolicy(policyOverrides);
  const host = rawHost.trim().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!host) {
    throw new Error("Datenbank-Host fehlt.");
  }
  if (!net.isIP(host) && /[\s/@:?#\\]/.test(host)) {
    throw new Error(`Ungültiger Datenbank-Host „${rawHost}“.`);
  }

  const lowerHost = host.toLowerCase();
  if (ALWAYS_BLOCKED_DB_HOSTS.has(lowerHost)) {
    throw new SsrfBlockedError(`SSRF-Schutz: Host „${host}“ ist immer gesperrt.`);
  }
  if ((lowerHost === "localhost" || lowerHost.endsWith(".localhost")) && !policy.allowLocalhost) {
    throw new SsrfBlockedError("SSRF-Schutz: „localhost“ ist im Produktivbetrieb gesperrt.");
  }

  const literalFamily = net.isIP(host);
  if (literalFamily === 4 || literalFamily === 6) {
    const err = checkResolvedIp(host, host, policy);
    if (err) throw new SsrfBlockedError(err);
    return { host, pinnedIp: host, family: literalFamily };
  }

  const addresses = await dns.lookup(host, { all: true, verbatim: true });
  if (!addresses || addresses.length === 0) {
    throw new Error(`DNS-Auflösung für „${host}“ lieferte keine Adresse.`);
  }
  for (const entry of addresses) {
    const reason = checkResolvedIp(entry.address, host, policy);
    if (reason) throw new SsrfBlockedError(reason);
  }
  const first = addresses[0]!;
  return {
    host,
    pinnedIp: first.address,
    family: first.family === 6 ? 6 : 4,
  };
}

function normalizeCellValue(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? "" : v.toISOString();
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

function resolveDbRowLimit(mode: "preview" | "sync", requestedMax?: number): number {
  const req =
    typeof requestedMax === "number" && Number.isFinite(requestedMax) && requestedMax > 0
      ? Math.floor(requestedMax)
      : undefined;
  if (mode === "preview") {
    return req !== undefined ? Math.min(req, PREVIEW_MAX_ROWS) : PREVIEW_MAX_ROWS;
  }
  let syncCap = DEFAULT_SYNC_MAX_ROWS;
  try {
    syncCap = Math.max(1, getConfig().SOURCE_MAX_PAGES * 500);
  } catch {
    syncCap = DEFAULT_SYNC_MAX_ROWS;
  }
  return req !== undefined ? Math.min(req, syncCap) : syncCap;
}

export type PgClientLike = {
  query<R extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
  ): Promise<{ rows: R[]; fields?: Array<{ name: string }> }>;
  end(): Promise<void>;
};

export type DbFetchOptions = {
  mode?: "preview" | "sync";
  timeoutMs?: number;
  onBatch?: (rows: FetchedRow[], fields: string[]) => Promise<void>;
  policy?: IpPolicyOptions;
};

/**
 * Executes a validated SQL query on a PostgreSQL client inside
 * `BEGIN TRANSACTION READ ONLY` + `SET LOCAL statement_timeout` using a
 * server-side `NO SCROLL CURSOR`, streaming batches up to `maxRows`.
 * Exported for direct testing against embedded/mock PG drivers.
 */
export async function executePostgresReadOnly(
  client: PgClientLike,
  rawSql: string,
  opts: {
    maxRows: number;
    timeoutMs: number;
    batchSize?: number;
    onBatch?: (rows: FetchedRow[], fields: string[]) => Promise<void>;
  },
): Promise<SourceFetchResult> {
  const t0 = Date.now();
  const checked = validateDbSql(rawSql, "postgres");
  if (!checked.ok) {
    await client.end().catch(() => undefined);
    return { ok: false, error: checked.error, ms: Date.now() - t0 };
  }

  const maxRows = Math.max(1, Math.floor(opts.maxRows));
  const batchSize = Math.max(1, Math.min(PG_CURSOR_BATCH_SIZE, Math.floor(opts.batchSize ?? PG_CURSOR_BATCH_SIZE)));
  const timeoutMs = Math.max(1_000, Math.floor(opts.timeoutMs));

  const allRows: FetchedRow[] = [];
  const sample: FetchedRow[] = [];
  const seenFields: string[] = [];
  const seenFieldSet = new Set<string>();
  let totalRowCount = 0;
  let pages = 0;

  try {
    await client.query("BEGIN TRANSACTION READ ONLY");
    await client.query(`SET LOCAL statement_timeout = ${timeoutMs}`);
    await client.query(`DECLARE cockpit_src NO SCROLL CURSOR FOR ${checked.sql}`);

    while (totalRowCount < maxRows) {
      const fetchCount = Math.min(batchSize, maxRows - totalRowCount);
      const res = await client.query(`FETCH ${fetchCount} FROM cockpit_src`);
      if (Array.isArray(res.fields) && seenFields.length === 0) {
        for (const f of res.fields) {
          if (f?.name && !seenFieldSet.has(f.name)) {
            seenFieldSet.add(f.name);
            seenFields.push(f.name);
          }
        }
      }

      const rawRows = Array.isArray(res.rows) ? res.rows : [];
      if (rawRows.length === 0) break;

      const batch: FetchedRow[] = [];
      for (const rawRow of rawRows) {
        const flat: FetchedRow = {};
        for (const [k, v] of Object.entries(rawRow)) {
          if (!seenFieldSet.has(k)) {
            seenFieldSet.add(k);
            seenFields.push(k);
          }
          flat[k] = normalizeCellValue(v);
        }
        batch.push(flat);
        if (sample.length < 5) sample.push(flat);
      }

      totalRowCount += batch.length;
      pages += 1;
      if (opts.onBatch && batch.length > 0) {
        await opts.onBatch(batch, seenFields);
      } else {
        allRows.push(...batch);
      }

      if (rawRows.length < fetchCount) break;
    }

    return {
      ok: true,
      ms: Date.now() - t0,
      rows: opts.onBatch ? [] : allRows,
      rowCount: totalRowCount,
      fields: seenFields,
      sample,
      pages: Math.max(1, pages),
    };
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    const msg = /statement timeout|canceling statement due to statement timeout/i.test(raw)
      ? `PostgreSQL-Zeitüberschreitung nach ${timeoutMs} ms.`
      : `PostgreSQL-Abfrage fehlgeschlagen: ${raw.slice(0, 260)}`;
    return { ok: false, error: msg, ms: Date.now() - t0 };
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    await client.end().catch(() => undefined);
  }
}

async function fetchPostgresExternal(
  db: DbSourceConfig,
  endpoint: ResolvedDbEndpoint,
  opts: { mode: "preview" | "sync"; maxRows: number; timeoutMs: number; onBatch?: DbFetchOptions["onBatch"] },
): Promise<SourceFetchResult> {
  const t0 = Date.now();
  const port = db.port ?? 5432;
  const useSsl = Boolean(db.ssl);

  const client = new PgClient({
    host: endpoint.pinnedIp,
    port,
    database: db.database.trim(),
    ...(db.username ? { user: db.username } : {}),
    ...(db.password !== undefined ? { password: db.password } : {}),
    connectionTimeoutMillis: opts.timeoutMs,
    statement_timeout: opts.timeoutMs,
    query_timeout: opts.timeoutMs + 2_000,
    ssl: useSsl
      ? {
          rejectUnauthorized: true,
          ...(net.isIP(endpoint.host) ? {} : { servername: endpoint.host }),
        }
      : false,
  });

  try {
    await client.connect();
  } catch (err) {
    await client.end().catch(() => undefined);
    const raw = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: `Keine Verbindung zu PostgreSQL (${raw.slice(0, 220)}).`,
      ms: Date.now() - t0,
    };
  }

  return executePostgresReadOnly(client as unknown as PgClientLike, db.sql, {
    maxRows: opts.maxRows,
    timeoutMs: opts.timeoutMs,
    onBatch: opts.onBatch,
  });
}

type ClickHouseJsonCompactPayload = {
  meta?: Array<{ name?: string; type?: string }>;
  data?: unknown[][];
};

async function fetchClickHouseExternal(
  db: DbSourceConfig,
  endpoint: ResolvedDbEndpoint,
  sql: string,
  opts: { maxRows: number; timeoutMs: number; onBatch?: DbFetchOptions["onBatch"] },
): Promise<SourceFetchResult> {
  const t0 = Date.now();
  const useSsl = Boolean(db.ssl);
  const port = db.port ?? (useSsl ? 8443 : 8123);
  const urlHost = net.isIPv6(endpoint.host) ? `[${endpoint.host}]` : endpoint.host;
  const url = `${useSsl ? "https" : "http"}://${urlHost}:${port}`;

  // Pin DNS inside Node's HTTP(S) Agent while keeping original Host + TLS SNI
  const pinnedLookup: http.AgentOptions["lookup"] = (_hostname, lookupOpts, cb) => {
    const wantAll = Boolean(
      typeof lookupOpts === "object" && lookupOpts && "all" in lookupOpts && lookupOpts.all,
    );
    if (wantAll) {
      const list: LookupAddress[] = [{ address: endpoint.pinnedIp, family: endpoint.family }];
      (cb as unknown as (e: null, addrs: LookupAddress[]) => void)(null, list);
    } else {
      cb(null, endpoint.pinnedIp, endpoint.family);
    }
  };
  const agent = useSsl
    ? new https.Agent({ lookup: pinnedLookup, keepAlive: false })
    : new http.Agent({ lookup: pinnedLookup, keepAlive: false });

  const client = createClient({
    url,
    database: db.database.trim(),
    ...(db.username ? { username: db.username } : {}),
    ...(db.password !== undefined ? { password: db.password } : {}),
    request_timeout: opts.timeoutMs + 2_000,
    compression: { response: false, request: false },
    http_agent: agent,
  });

  try {
    const maxExecSec = Math.max(1, Math.ceil(opts.timeoutMs / 1000));
    const boundedSql = `SELECT * FROM (\n${sql}\n) LIMIT ${opts.maxRows}`;
    const resultSet = await client.query({
      query: boundedSql,
      format: "JSONCompact",
      clickhouse_settings: {
        readonly: "1",
        max_execution_time: maxExecSec,
      },
    });
    const payload = (await resultSet.json()) as ClickHouseJsonCompactPayload;
    const meta = Array.isArray(payload.meta) ? payload.meta : [];
    const data = Array.isArray(payload.data) ? payload.data : [];
    const fields = meta.map((m, idx) => m?.name || `col_${idx + 1}`);
    const limited = data.slice(0, opts.maxRows);

    const rows: FetchedRow[] = [];
    const sample: FetchedRow[] = [];
    for (const rawRow of limited) {
      const flat: FetchedRow = {};
      for (let i = 0; i < fields.length; i += 1) {
        flat[fields[i]!] = normalizeCellValue(rawRow[i]);
      }
      rows.push(flat);
      if (sample.length < 5) sample.push(flat);
    }

    let pages = 1;
    if (opts.onBatch && rows.length > 0) {
      pages = 0;
      for (let i = 0; i < rows.length; i += PG_CURSOR_BATCH_SIZE) {
        const chunk = rows.slice(i, i + PG_CURSOR_BATCH_SIZE);
        await opts.onBatch(chunk, fields);
        pages += 1;
      }
    }

    return {
      ok: true,
      ms: Date.now() - t0,
      rows: opts.onBatch ? [] : rows,
      rowCount: rows.length,
      fields,
      sample,
      pages,
    };
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    const msg = /TIMEOUT_EXCEEDED|AbortError|timed out|timeout/i.test(raw)
      ? `ClickHouse-Zeitüberschreitung nach ${opts.timeoutMs} ms.`
      : `ClickHouse-Abfrage fehlgeschlagen: ${raw.slice(0, 260)}`;
    return { ok: false, error: msg, ms: Date.now() - t0 };
  } finally {
    await client.close().catch(() => undefined);
    agent.destroy();
  }
}

/**
 * Fetches rows from a direct external SQL database (`kind: "db"`, PostgreSQL or ClickHouse)
 * with SQL guardrails, DNS-pinned SSRF protection, and read-only bounded execution.
 */
export async function fetchDbSourceData(
  db: DbSourceConfig | undefined | null,
  opts?: DbFetchOptions,
): Promise<SourceFetchResult> {
  const t0 = Date.now();
  if (!db || typeof db !== "object") {
    return { ok: false, error: "Keine Datenbank-Konfiguration angegeben." };
  }
  const dialect: DbDialect = db.dialect === "clickhouse" ? "clickhouse" : "postgres";
  if (!db.host?.trim()) {
    return { ok: false, error: "Bitte gib einen Datenbank-Host an.", ms: Date.now() - t0 };
  }
  if (!db.database?.trim()) {
    return { ok: false, error: "Bitte gib einen Datenbanknamen an.", ms: Date.now() - t0 };
  }
  if (db.port !== undefined && (!Number.isInteger(db.port) || db.port < 1 || db.port > 65535)) {
    return { ok: false, error: "Der Datenbank-Port muss zwischen 1 und 65535 liegen.", ms: Date.now() - t0 };
  }

  const sqlCheck = validateDbSql(db.sql, dialect);
  if (!sqlCheck.ok) {
    return { ok: false, error: sqlCheck.error, ms: Date.now() - t0 };
  }

  let endpoint: ResolvedDbEndpoint;
  try {
    endpoint = await resolveAndPinHost(db.host, opts?.policy);
  } catch (err) {
    if (err instanceof SsrfBlockedError) {
      return { ok: false, error: err.message, ms: Date.now() - t0 };
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      ms: Date.now() - t0,
    };
  }

  const mode = opts?.mode ?? "preview";
  const timeoutMs =
    typeof opts?.timeoutMs === "number" && Number.isFinite(opts.timeoutMs)
      ? Math.max(1_000, Math.min(300_000, opts.timeoutMs))
      : DEFAULT_DB_TIMEOUT_MS;
  const maxRows = resolveDbRowLimit(mode, db.maxRows);

  if (dialect === "clickhouse") {
    return fetchClickHouseExternal(db, endpoint, sqlCheck.sql, {
      maxRows,
      timeoutMs,
      onBatch: opts?.onBatch,
    });
  }

  return fetchPostgresExternal(db, endpoint, {
    mode,
    maxRows,
    timeoutMs,
    onBatch: opts?.onBatch,
  });
}
