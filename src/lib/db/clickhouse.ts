import { createClient, type ClickHouseClient } from "@clickhouse/client";
import { getConfig } from "../config";
import { CubeQueryError } from "../cube/exec/types";

export interface ClickHouseConnectionConfig {
  url: string;
  database: string;
  username?: string;
  password?: string;
  timeoutMs: number;
  /** Defaults to `{ response: true, request: false }`. Sandbox clients with `readonly = 1` disable response compression so no `enable_http_compression` setting is sent. */
  compression?: { response: boolean; request: boolean };
}

export interface ClickHouseQueryOptions {
  timeoutMs?: number;
  /** Default 2 GiB per-query memory ceiling to protect shared server resources. */
  maxMemoryBytes?: number;
  /** Enable ClickHouse built-in query cache for repeated dashboard queries (default: false). */
  useQueryCache?: boolean;
  /** Optional ClickHouse query_id for diagnostics/audit trails. */
  queryId?: string;
}

/** Minimal read-only query interface consumed by `exec/clickhouse/` (mockable in tests). */
export interface ClickHouseRunner {
  queryRows<T extends Record<string, unknown>>(
    sql: string,
    params: Record<string, unknown>,
    opts?: ClickHouseQueryOptions,
  ): Promise<T[]>;
}

const DEFAULT_MAX_MEMORY_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB

let singleton: ClickHouseClient | null = null;
let singletonRunner: ClickHouseRunner | null = null;

/** True when `CLICKHOUSE_URL` is configured. */
export function isClickHouseConfigured(): boolean {
  return Boolean(getConfig().CLICKHOUSE_URL);
}

function mapClickHouseError(err: unknown): CubeQueryError {
  const msg = err instanceof Error ? err.message : String(err);
  const code = (err as { code?: string | number } | null)?.code;
  if (
    code === "159" ||
    code === 159 ||
    /TIMEOUT_EXCEEDED|AbortError|timed out|timeout/i.test(msg)
  ) {
    return new CubeQueryError(
      "E_SQL_TIMEOUT",
      "Die Abfrage hat das Zeitlimit überschritten. Bitte Filter einschränken.",
    );
  }
  return new CubeQueryError(
    "E_SOURCE_UNAVAILABLE",
    "Die ClickHouse-Datenquelle ist aktuell nicht erreichbar oder die Tabelle existiert nicht.",
  );
}

/** Creates an explicit ClickHouse client (used by app singleton and standalone scripts). */
export function createClickHouseClient(cfg: ClickHouseConnectionConfig): ClickHouseClient {
  return createClient({
    url: cfg.url,
    database: cfg.database,
    ...(cfg.username ? { username: cfg.username } : {}),
    ...(cfg.password !== undefined ? { password: cfg.password } : {}),
    request_timeout: cfg.timeoutMs + 2_000,
    compression: cfg.compression ?? { response: true, request: false },
  });
}

/** Wraps a `ClickHouseClient` into a strictly read-only `ClickHouseRunner` (Spec D4). */
export function createClickHouseRunner(
  client: ClickHouseClient,
  defaultTimeoutMs = 30_000,
): ClickHouseRunner {
  return {
    async queryRows<T extends Record<string, unknown>>(
      sql: string,
      params: Record<string, unknown>,
      opts?: ClickHouseQueryOptions,
    ): Promise<T[]> {
      const timeoutMs = opts?.timeoutMs ?? defaultTimeoutMs;
      const maxExecSec = Math.max(1, Math.ceil(timeoutMs / 1000));
      const maxMem = String(opts?.maxMemoryBytes ?? DEFAULT_MAX_MEMORY_BYTES);
      try {
        const resultSet = await client.query({
          query: sql,
          query_params: params,
          format: "JSONEachRow",
          ...(opts?.queryId ? { query_id: opts.queryId } : {}),
          clickhouse_settings: {
            readonly: "1",
            max_execution_time: maxExecSec,
            max_memory_usage: maxMem,
            ...(opts?.useQueryCache ? { use_query_cache: 1 } : {}),
          },
        });
        return (await resultSet.json<T>()) as T[];
      } catch (err) {
        throw mapClickHouseError(err);
      }
    },
  };
}

/** Returns the app's singleton ClickHouse client configured via `getConfig()`. */
export function getClickHouseClient(): ClickHouseClient {
  if (!singleton) {
    const cfg = getConfig();
    if (!cfg.CLICKHOUSE_URL) {
      throw new CubeQueryError(
        "E_SOURCE_UNAVAILABLE",
        "CLICKHOUSE_URL ist nicht konfiguriert.",
      );
    }
    singleton = createClickHouseClient({
      url: cfg.CLICKHOUSE_URL,
      database: cfg.CLICKHOUSE_DATABASE,
      username: cfg.CLICKHOUSE_USER,
      password: cfg.CLICKHOUSE_PASSWORD,
      timeoutMs: cfg.CUBE_SQL_TIMEOUT_MS,
    });
  }
  return singleton;
}

/** Returns the app's singleton read-only `ClickHouseRunner`. */
export function getClickHouseRunner(): ClickHouseRunner {
  if (!singletonRunner) {
    const cfg = getConfig();
    singletonRunner = createClickHouseRunner(getClickHouseClient(), cfg.CUBE_SQL_TIMEOUT_MS);
  }
  return singletonRunner;
}

export async function closeClickHouseClient(): Promise<void> {
  if (singleton) {
    await singleton.close();
    singleton = null;
    singletonRunner = null;
  }
}
