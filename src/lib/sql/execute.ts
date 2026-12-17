import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { getClickHouseClient, isClickHouseConfigured } from "@/lib/db/clickhouse";
import type { CubeAnswer } from "@/lib/cube/resolve";
import { sqlResultToCubeResult, type SqlColumnMeta } from "./adapter";
import { decodeSqlBase64, querySqlProps, sqlResultKey, validateSqlQuery } from "./guard";
import { ensureSqlSandboxForScope, resolveSqlScope, type SqlViewer } from "./sandbox";

/**
 * Sandboxed ClickHouse SQL execution, cancellation, rate limiting, and
 * server-side `<QuerySql … />` resolution for published reports & dashboards.
 */

export const MAX_SQL_RETURN_ROWS = 5_000;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_QUERIES = 30;

export type SqlExecutionStats = {
  elapsedMs: number;
  rowsRead: number;
  bytesRead: number;
  rowsReturned: number;
};

export type SqlExecutionResult =
  | {
      ok: true;
      queryId: string;
      columns: SqlColumnMeta[];
      rows: unknown[][];
      cubeResult: ReturnType<typeof sqlResultToCubeResult>;
      truncated: boolean;
      stats: SqlExecutionStats;
    }
  | {
      ok: false;
      queryId?: string;
      error: string;
      errorCode: string;
    };

type JsonCompactResponse = {
  meta?: SqlColumnMeta[];
  data?: unknown[][];
  rows?: number;
  statistics?: {
    elapsed?: number;
    rows_read?: number;
    bytes_read?: number;
  };
};

/** Per-user sliding-window rate limiter (`sub -> timestamps`). */
const rateWindows = new Map<string, number[]>();

/** Active running SQL queries (`queryId -> ownerSub`) for safe scoped `KILL QUERY`. */
const activeQueries = new Map<string, { sub: string; startedAt: number }>();

function checkRateLimit(sub: string): boolean {
  const now = Date.now();
  const prev = rateWindows.get(sub) ?? [];
  const recent = prev.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  if (recent.length >= RATE_LIMIT_MAX_QUERIES) {
    rateWindows.set(sub, recent);
    return false;
  }
  recent.push(now);
  rateWindows.set(sub, recent);
  return true;
}

function makeQueryId(sub: string): string {
  const userTag = createHash("sha256").update(sub).digest("hex").slice(0, 8);
  return `sql_${userTag}_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

function mapSandboxError(err: unknown): { code: string; message: string } {
  const raw = err instanceof Error ? err.message : String(err);
  const code = String((err as { code?: string | number } | null)?.code ?? "");

  if (code === "159" || /TIMEOUT_EXCEEDED|AbortError|timed out/i.test(raw)) {
    return {
      code: "E_SQL_TIMEOUT",
      message: "Die SQL-Abfrage hat das Zeitlimit (15 s) überschritten. Bitte schränke die Datenmenge über WHERE oder GROUP BY ein.",
    };
  }
  if (code === "241" || /MEMORY_LIMIT_EXCEEDED/i.test(raw)) {
    return {
      code: "E_SQL_MEMORY",
      message: "Die SQL-Abfrage hat das Speicherlimit (1 GiB) überschritten. Bitte reduziere Joins oder gruppiere gröber.",
    };
  }
  if (code === "158" || /TOO_MANY_ROWS|MAX_ROWS_TO_READ/i.test(raw)) {
    return {
      code: "E_SQL_ROWS_READ",
      message: "Die Abfrage überschreitet das maximale Scan-Limit (50 Mio. Zeilen).",
    };
  }
  if (code === "202" || /TOO_MANY_SIMULTANEOUS_QUERIES/i.test(raw)) {
    return {
      code: "E_SQL_CONCURRENCY",
      message: "Zu viele gleichzeitige SQL-Abfragen. Bitte kurz warten und erneut ausführen.",
    };
  }
  if (code === "201" || /QUOTA_EXCEEDED/i.test(raw)) {
    return {
      code: "E_SQL_QUOTA",
      message: "Stündliches Abfrage-Kontingent für SQL-Abfragen erreicht.",
    };
  }
  if (code === "497" || /ACCESS_DENIED|Not enough privileges/i.test(raw)) {
    return {
      code: "E_SQL_FORBIDDEN",
      message: "Zugriff verweigert: Diese Tabelle oder Funktion ist für deine Rolle nicht freigegeben.",
    };
  }
  if (code === "164" || /READONLY|Cannot modify/i.test(raw)) {
    return {
      code: "E_SQL_READONLY",
      message: "Die SQL-Sandbox ist strikt schreibgeschützt (readonly = 1).",
    };
  }
  if (code === "60" || /UNKNOWN_TABLE/i.test(raw)) {
    return {
      code: "E_SQL_UNKNOWN_TABLE",
      message: "Unbekannte Tabelle oder View (oder fehlende Berechtigung für personenbezogene Daten). Prüfe die verfügbaren Views im Schema-Browser.",
    };
  }
  if (code === "394" || /QUERY_WAS_CANCELLED/i.test(raw)) {
    return {
      code: "E_SQL_CANCELLED",
      message: "Die SQL-Abfrage wurde abgebrochen.",
    };
  }
  // Surface concise ClickHouse syntax/column errors safely (stripped of stack traces/server paths)
  const cleanLine = raw
    .replace(/:\s*In scope[\s\S]*$/i, "")
    .replace(/\((?:version|official build)[\s\S]*$/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 260);
  return {
    code: "E_SQL_EXEC",
    message: cleanLine || "SQL-Fehler bei der Ausführung.",
  };
}

/**
 * Executes a user-authored ClickHouse SQL query strictly inside the viewer's
 * isolated ClickHouse 24.8 sandbox (`readonly = 1 CONST`, curated views only).
 */
export async function executeSqlForViewer(
  viewer: SqlViewer,
  rawSql: string,
  opts?: {
    /** Optional client-supplied correlation suffix (validated) or server-generated. */
    queryId?: string;
    /** Skip interactive rate limit for server-side published report/dashboard rendering. */
    skipRateLimit?: boolean;
    /** Display label for the resulting CubeResult. */
    label?: string;
  },
): Promise<SqlExecutionResult> {
  if (!isClickHouseConfigured()) {
    return {
      ok: false,
      error: "Der SQL-Editor benötigt ClickHouse (CLICKHOUSE_URL ist nicht konfiguriert).",
      errorCode: "E_SQL_UNCONFIGURED",
    };
  }

  const checked = validateSqlQuery(rawSql);
  if (!checked.ok) {
    return { ok: false, error: checked.error, errorCode: "E_SQL_GUARD" };
  }

  if (!opts?.skipRateLimit && !checkRateLimit(viewer.sub)) {
    return {
      ok: false,
      error: "Zu viele SQL-Abfragen pro Minute (Limit: 30/min). Bitte kurz warten.",
      errorCode: "E_SQL_RATE_LIMIT",
    };
  }

  const scope = resolveSqlScope(viewer);
  const queryId =
    opts?.queryId && /^sql_[a-zA-Z0-9_-]{8,48}$/.test(opts.queryId)
      ? opts.queryId
      : makeQueryId(viewer.sub);

  const t0 = performance.now();
  activeQueries.set(queryId, { sub: viewer.sub, startedAt: Date.now() });

  try {
    const { client } = await ensureSqlSandboxForScope(scope);
    const resultSet = await client.query({
      query: checked.sql,
      format: "JSONCompact",
      query_id: queryId,
    });
    const payload = (await resultSet.json()) as JsonCompactResponse;
    const columns = Array.isArray(payload.meta) ? payload.meta : [];
    const allRows = Array.isArray(payload.data) ? payload.data : [];
    const truncated = allRows.length > MAX_SQL_RETURN_ROWS;
    const rows = truncated ? allRows.slice(0, MAX_SQL_RETURN_ROWS) : allRows;

    const elapsedMs = Math.round(
      (payload.statistics?.elapsed !== undefined ? payload.statistics.elapsed * 1000 : performance.now() - t0) * 10,
    ) / 10;
    const stats: SqlExecutionStats = {
      elapsedMs,
      rowsRead: Number(payload.statistics?.rows_read ?? 0),
      bytesRead: Number(payload.statistics?.bytes_read ?? 0),
      rowsReturned: rows.length,
    };

    const cubeResult = sqlResultToCubeResult(columns, rows, opts?.label ?? "SQL");

    console.info(
      JSON.stringify({
        event: "sql.execute",
        ok: true,
        sub: viewer.sub,
        role: viewer.role,
        sandboxUser: scope.username,
        database: scope.database,
        queryId,
        elapsedMs: stats.elapsedMs,
        rowsRead: stats.rowsRead,
        bytesRead: stats.bytesRead,
        rowsReturned: stats.rowsReturned,
        truncated,
      }),
    );

    return {
      ok: true,
      queryId,
      columns,
      rows,
      cubeResult,
      truncated,
      stats,
    };
  } catch (err) {
    const mapped = mapSandboxError(err);
    const elapsedMs = Math.round((performance.now() - t0) * 10) / 10;
    console.warn(
      JSON.stringify({
        event: "sql.execute",
        ok: false,
        sub: viewer.sub,
        role: viewer.role,
        sandboxUser: scope.username,
        queryId,
        elapsedMs,
        errorCode: mapped.code,
      }),
    );
    return {
      ok: false,
      queryId,
      error: mapped.message,
      errorCode: mapped.code,
    };
  } finally {
    activeQueries.delete(queryId);
  }
}

/** Cancels a running SQL query via ClickHouse `KILL QUERY`, scoped strictly to the caller's own queryId (or admin). */
export async function cancelSqlQueryForViewer(
  viewer: SqlViewer,
  queryId: string,
): Promise<{ ok: boolean; cancelled: boolean }> {
  if (!isClickHouseConfigured() || !/^sql_[a-zA-Z0-9_-]{8,48}$/.test(queryId)) {
    return { ok: false, cancelled: false };
  }
  const active = activeQueries.get(queryId);
  if (active && active.sub !== viewer.sub && viewer.role !== "admin") {
    return { ok: false, cancelled: false };
  }
  // Even if `active` just finished, verify ownership prefix for non-admins
  if (!active && viewer.role !== "admin") {
    const expectedPrefix = `sql_${createHash("sha256").update(viewer.sub).digest("hex").slice(0, 8)}_`;
    if (!queryId.startsWith(expectedPrefix)) {
      return { ok: false, cancelled: false };
    }
  }

  try {
    const adminClient = getClickHouseClient();
    await adminClient.command({
      query: `KILL QUERY WHERE query_id = {qid:String} ASYNC`,
      query_params: { qid: queryId },
    });
    console.info(JSON.stringify({ event: "sql.cancel", sub: viewer.sub, queryId }));
    return { ok: true, cancelled: true };
  } catch {
    return { ok: false, cancelled: false };
  }
}

/**
 * Resolves every `<QuerySql … />` tag inside a report's MDX under the VIEWER's
 * own ClickHouse sandbox permissions. Keys match `sqlResultKey(sqlB64)`.
 */
export async function resolveReportSql(
  viewer: SqlViewer,
  mdx: string,
): Promise<Record<string, CubeAnswer>> {
  const tags = querySqlProps(mdx);
  if (tags.length === 0) return {};

  const out: Record<string, CubeAnswer> = {};
  await Promise.all(
    tags.map(async (p) => {
      if (!p.sqlB64) return;
      const key = sqlResultKey(p.sqlB64);
      if (key in out) return;
      const sql = decodeSqlBase64(p.sqlB64);
      if (sql === null) {
        out[key] = { ok: false, error: "Ungültige SQL-Kodierung im Report." };
        return;
      }
      const res = await executeSqlForViewer(viewer, sql, {
        skipRateLimit: true,
        label: p.title || "SQL",
      });
      if (!res.ok) {
        out[key] = { ok: false, error: res.error };
        return;
      }
      out[key] = {
        ok: true,
        result: res.cubeResult,
        source: "clickhouse",
        sourceLabel: res.truncated
          ? `ClickHouse SQL (auf ${MAX_SQL_RETURN_ROWS.toLocaleString("de-DE")} Zeilen gekürzt · ${res.stats.elapsedMs} ms)`
          : `ClickHouse SQL (${res.stats.elapsedMs} ms)`,
      };
    }),
  );
  return out;
}
