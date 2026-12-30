/**
 * Production preflight checks (`npm run preflight`):
 *   - Validates configuration via `getConfig()` (`src/lib/config.ts`)
 *   - Enforces production safety rules (`AUTH_MODE`, `SESSION_SECRET`, `APP_URL`, `SECRETS_ENCRYPTION_KEY`)
 *   - Verifies writable data directories (`REPORTS_DIR`, `REPORT_DEFINITIONS_DIR`, `DATA_MODEL_DIR`, `DASHBOARDS_DIR`, `SETTINGS_DIR`)
 *   - Optionally checks PostgreSQL & ClickHouse connectivity (auto when configured unless `--skip-connections`)
 *   - Never prints secrets, tokens, passwords, or credentials
 */
import "./server-runtime";
import { randomBytes } from "node:crypto";
import { mkdir, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "pg";
import { getConfig, type Config } from "../src/lib/config";
import { createClickHouseClient } from "../src/lib/db/clickhouse";

export type PreflightStatus = "pass" | "warn" | "fail";

export interface PreflightCheck {
  name: string;
  status: PreflightStatus;
  detail: string;
}

export interface PreflightResult {
  ok: boolean;
  nodeEnv: string;
  checks: PreflightCheck[];
  summary: {
    pass: number;
    warn: number;
    fail: number;
  };
}

export interface PreflightOptions {
  /** Optional environment map for in-process testing without mutating `process.env`. */
  env?: Record<string, string | undefined>;
  /** Optional custom config loader (defaults to `getConfig` when `env` is omitted). */
  loadConfig?: () => Config;
  /** Override NODE_ENV (defaults to `env?.NODE_ENV ?? process.env.NODE_ENV ?? "development"`). */
  nodeEnv?: string;
  /** Require and check PostgreSQL connectivity. */
  checkDb?: boolean;
  /** Require and check ClickHouse connectivity. */
  checkClickHouse?: boolean;
  /** Skip all external DB / ClickHouse connectivity checks. */
  skipConnections?: boolean;
  /** Override directory writability check (used in tests). */
  checkDirWritable?: (dir: string) => Promise<void>;
  /** Override PostgreSQL connectivity probe (used in tests). */
  probeDb?: (databaseUrl: string) => Promise<{ version?: string; migrationsCount?: number | null }>;
  /** Override ClickHouse connectivity probe (used in tests). */
  probeClickHouse?: (cfg: {
    url: string;
    database: string;
    username?: string;
    password?: string;
    timeoutMs: number;
  }) => Promise<{ version?: string }>;
}

type PreflightConfigView = {
  APP_URL: string;
  SESSION_SECRET: string;
  SECRETS_ENCRYPTION_KEY?: string;
  AUTH_MODE: string;
  OIDC_ISSUER?: string;
  OIDC_CLIENT_ID?: string;
  OIDC_CLIENT_SECRET?: string;
  DATABASE_URL?: string;
  CLICKHOUSE_URL?: string;
  CLICKHOUSE_DATABASE: string;
  CLICKHOUSE_USER?: string;
  CLICKHOUSE_PASSWORD?: string;
  CUBE_SQL_TIMEOUT_MS: number;
  REPORTS_DIR: string;
  REPORT_DEFINITIONS_DIR: string;
  DATA_MODEL_DIR: string;
  DASHBOARDS_DIR: string;
  SETTINGS_DIR: string;
};

const WEAK_SECRET_FRAGMENTS = [
  "change-me",
  "changeme",
  "dev-secret",
  "placeholder",
  "example-secret",
  "replace-me",
  "your-secret",
  "default-secret",
];

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0"]);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Collects secret values from an environment map so they can be stripped from any diagnostic output. */
export function collectSecretsFromEnv(env: Record<string, string | undefined>): string[] {
  const keys = [
    "SESSION_SECRET",
    "SECRETS_ENCRYPTION_KEY",
    "OIDC_CLIENT_SECRET",
    "LLM_API_KEY",
    "TIDI_TOKEN",
    "REPORTS_TOKEN",
    "CLICKHOUSE_PASSWORD",
    "POSTGRES_PASSWORD",
  ];
  const secrets: string[] = [];
  for (const k of keys) {
    const val = env[k]?.trim();
    if (val && val.length >= 4) secrets.push(val);
  }
  const dbUrl = env.DATABASE_URL?.trim();
  if (dbUrl) {
    try {
      const parsed = new URL(dbUrl);
      if (parsed.password && parsed.password.length >= 4) {
        secrets.push(parsed.password);
        secrets.push(decodeURIComponent(parsed.password));
      }
    } catch {
      const match = dbUrl.match(/\/\/[^:/@\s]+:([^@\s]+)@/);
      if (match?.[1] && match[1].length >= 4) secrets.push(match[1]);
    }
  }
  return Array.from(new Set(secrets));
}

/** Redacts URL credentials, Bearer tokens, key=value secrets, and known secret literals. */
export function redactSecrets(input: string, extraSecrets: readonly (string | undefined)[] = []): string {
  let out = input;

  // Redact user:password@ inside URLs
  out = out.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^:/@\s]+):([^@\s]+)@/g, "$1$2:***@");

  // Redact Bearer tokens
  out = out.replace(/\b(Bearer\s+)([^\s,"']+)/gi, "$1[REDACTED]");

  // Redact common secret key=value patterns
  out = out.replace(
    /\b(password|passwd|secret|token|api[_-]?key|client[_-]?secret|authorization)\s*[:=]\s*([^\s&;,"']+)/gi,
    "$1=[REDACTED]",
  );

  const literals = extraSecrets
    .map((s) => s?.trim() ?? "")
    .filter((s) => s.length >= 4)
    .sort((a, b) => b.length - a.length);

  for (const secret of literals) {
    out = out.replace(new RegExp(escapeRegExp(secret), "g"), "[REDACTED]");
  }
  return out;
}

/** Formats a URL without username/password/query/fragment for safe logging. */
export function safeEndpointSummary(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    return `${u.protocol}//${u.host}${u.pathname === "/" ? "" : u.pathname}`;
  } catch {
    return "[invalid-url]";
  }
}

function optionalEnv(env: Record<string, string | undefined>, key: string): string | undefined {
  const raw = env[key];
  return raw && raw.trim() ? raw.trim() : undefined;
}

function viewFromEnv(env: Record<string, string | undefined>, nodeEnv: string): PreflightConfigView {
  const authMode = (optionalEnv(env, "AUTH_MODE") ?? "oidc").toLowerCase();
  if (authMode !== "oidc" && authMode !== "local" && authMode !== "dev") {
    throw new Error(`Invalid configuration – AUTH_MODE: Invalid enum value '${authMode}'`);
  }

  const appUrl = optionalEnv(env, "APP_URL") ?? "http://localhost:3000";
  const sessionSecret = env.SESSION_SECRET ?? "";
  if (sessionSecret.length < 32) {
    throw new Error("Invalid configuration – SESSION_SECRET: SESSION_SECRET must be at least 32 characters");
  }

  const databaseUrl = optionalEnv(env, "DATABASE_URL");
  const oidcIssuer = optionalEnv(env, "OIDC_ISSUER");
  const oidcClientId = optionalEnv(env, "OIDC_CLIENT_ID");
  const clickhouseUrl = optionalEnv(env, "CLICKHOUSE_URL");
  if (clickhouseUrl && !/^https?:\/\/.+/.test(clickhouseUrl)) {
    throw new Error("Invalid configuration – CLICKHOUSE_URL: CLICKHOUSE_URL must be an http(s) URL");
  }

  const clickhouseDb = optionalEnv(env, "CLICKHOUSE_DATABASE") ?? "analytics";
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(clickhouseDb)) {
    throw new Error("Invalid configuration – CLICKHOUSE_DATABASE: must be a valid SQL identifier");
  }

  if (authMode === "dev" && nodeEnv === "production") {
    throw new Error("AUTH_MODE=dev is not allowed in production");
  }
  if (authMode === "local" && !databaseUrl) {
    throw new Error("AUTH_MODE=local requires DATABASE_URL – users are stored in the database (users table)");
  }
  if (authMode === "oidc" && (!oidcIssuer || !oidcClientId)) {
    throw new Error("AUTH_MODE=oidc requires OIDC_ISSUER and OIDC_CLIENT_ID");
  }

  const timeoutRaw = optionalEnv(env, "CUBE_SQL_TIMEOUT_MS");
  const timeoutMs = timeoutRaw ? Number(timeoutRaw) : 30_000;

  return {
    APP_URL: appUrl,
    SESSION_SECRET: sessionSecret,
    SECRETS_ENCRYPTION_KEY: optionalEnv(env, "SECRETS_ENCRYPTION_KEY"),
    AUTH_MODE: authMode,
    OIDC_ISSUER: oidcIssuer,
    OIDC_CLIENT_ID: oidcClientId,
    OIDC_CLIENT_SECRET: optionalEnv(env, "OIDC_CLIENT_SECRET"),
    DATABASE_URL: databaseUrl,
    CLICKHOUSE_URL: clickhouseUrl,
    CLICKHOUSE_DATABASE: clickhouseDb,
    CLICKHOUSE_USER: optionalEnv(env, "CLICKHOUSE_USER"),
    CLICKHOUSE_PASSWORD: optionalEnv(env, "CLICKHOUSE_PASSWORD"),
    CUBE_SQL_TIMEOUT_MS: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 30_000,
    REPORTS_DIR: optionalEnv(env, "REPORTS_DIR") ?? "./data/reports",
    REPORT_DEFINITIONS_DIR: optionalEnv(env, "REPORT_DEFINITIONS_DIR") ?? "./data/report-definitions",
    DATA_MODEL_DIR: optionalEnv(env, "DATA_MODEL_DIR") ?? "./data/data-model",
    DASHBOARDS_DIR: optionalEnv(env, "DASHBOARDS_DIR") ?? "./data/dashboards",
    SETTINGS_DIR: optionalEnv(env, "SETTINGS_DIR") ?? "./data/settings",
  };
}

function isWeakSecret(secret: string): boolean {
  const lower = secret.toLowerCase();
  if (WEAK_SECRET_FRAGMENTS.some((frag) => lower.includes(frag))) return true;
  if (new Set(secret).size < 8) return true;
  return false;
}

async function defaultCheckDirWritable(dir: string): Promise<void> {
  const resolved = path.resolve(dir);
  await mkdir(resolved, { recursive: true });
  const info = await stat(resolved);
  if (!info.isDirectory()) {
    throw new Error(`Path is not a directory: ${resolved}`);
  }
  const probeFile = path.join(resolved, `.preflight-${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
  await writeFile(probeFile, "ok", "utf8");
  try {
    await unlink(probeFile);
  } catch {
    // ignore cleanup error if already removed
  }
}

async function defaultProbeDb(databaseUrl: string): Promise<{ version?: string; migrationsCount?: number | null }> {
  const client = new Client({ connectionString: databaseUrl, connectionTimeoutMillis: 5_000 });
  try {
    await client.connect();
    const verRes = await client.query<{ version: string }>("SELECT version()");
    const match = verRes.rows[0]?.version?.match(/PostgreSQL\s+([\d.]+)/);
    let migrationsCount: number | null = null;
    try {
      const migRes = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM _migrations");
      migrationsCount = Number(migRes.rows[0]?.n ?? 0);
    } catch {
      migrationsCount = null;
    }
    return { version: match?.[1], migrationsCount };
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function defaultProbeClickHouse(cfg: {
  url: string;
  database: string;
  username?: string;
  password?: string;
  timeoutMs: number;
}): Promise<{ version?: string }> {
  const client = createClickHouseClient({
    url: cfg.url,
    database: cfg.database,
    username: cfg.username,
    password: cfg.password,
    timeoutMs: Math.min(cfg.timeoutMs, 5_000),
  });
  try {
    const res = await client.query({
      query: "SELECT version() AS version",
      format: "JSONEachRow",
    });
    const rows = (await res.json<{ version?: string }>()) as { version?: string }[];
    return { version: rows[0]?.version };
  } finally {
    await client.close().catch(() => undefined);
  }
}

function summarize(checks: PreflightCheck[]): PreflightResult["summary"] {
  let pass = 0;
  let warn = 0;
  let fail = 0;
  for (const c of checks) {
    if (c.status === "pass") pass += 1;
    else if (c.status === "warn") warn += 1;
    else fail += 1;
  }
  return { pass, warn, fail };
}

/** Runs all preflight checks without printing to stdout/stderr or mutating process exit codes. */
export async function runPreflight(options: PreflightOptions = {}): Promise<PreflightResult> {
  const env = options.env ?? process.env;
  const nodeEnv = options.nodeEnv ?? env.NODE_ENV ?? process.env.NODE_ENV ?? "development";
  const isProd = nodeEnv === "production";
  const secrets = collectSecretsFromEnv(env);
  const checks: PreflightCheck[] = [];

  const pushCheck = (name: string, status: PreflightStatus, detail: string): void => {
    checks.push({
      name,
      status,
      detail: redactSecrets(detail, secrets),
    });
  };

  let cfg: PreflightConfigView | null = null;
  try {
    if (options.loadConfig) {
      cfg = options.loadConfig();
    } else if (options.env) {
      cfg = viewFromEnv(options.env, nodeEnv);
    } else {
      cfg = getConfig();
    }
    pushCheck("config", "pass", "configuration schema valid");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    pushCheck("config", "fail", msg);
  }

  if (cfg) {
    for (const s of [cfg.SESSION_SECRET, cfg.SECRETS_ENCRYPTION_KEY, cfg.OIDC_CLIENT_SECRET, cfg.CLICKHOUSE_PASSWORD]) {
      if (s && s.length >= 4 && !secrets.includes(s)) secrets.push(s);
    }

    // 1. Auth mode safety
    if (isProd && cfg.AUTH_MODE === "dev") {
      pushCheck("auth_mode", "fail", "AUTH_MODE=dev is not allowed in production");
    } else if (cfg.AUTH_MODE === "oidc") {
      if (!cfg.OIDC_ISSUER || !cfg.OIDC_CLIENT_ID) {
        pushCheck("auth_mode", "fail", "AUTH_MODE=oidc requires OIDC_ISSUER and OIDC_CLIENT_ID");
      } else {
        try {
          const issuerUrl = new URL(cfg.OIDC_ISSUER);
          if (issuerUrl.protocol !== "http:" && issuerUrl.protocol !== "https:") {
            pushCheck("auth_mode", "fail", "OIDC_ISSUER must use http(s)");
          } else if (isProd && issuerUrl.protocol !== "https:") {
            pushCheck("auth_mode", "warn", `OIDC_ISSUER uses http:// in production (${safeEndpointSummary(cfg.OIDC_ISSUER)})`);
          } else if (isProd && !cfg.OIDC_CLIENT_SECRET) {
            pushCheck("auth_mode", "warn", "AUTH_MODE=oidc configured without OIDC_CLIENT_SECRET (public PKCE client only)");
          } else {
            pushCheck("auth_mode", "pass", `oidc (${safeEndpointSummary(cfg.OIDC_ISSUER)})`);
          }
        } catch {
          pushCheck("auth_mode", "fail", "OIDC_ISSUER is not a valid URL");
        }
      }
    } else if (cfg.AUTH_MODE === "local" && !cfg.DATABASE_URL) {
      pushCheck("auth_mode", "fail", "AUTH_MODE=local requires DATABASE_URL");
    } else {
      pushCheck("auth_mode", "pass", `AUTH_MODE=${cfg.AUTH_MODE}`);
    }

    // 2. SESSION_SECRET strength
    if (!cfg.SESSION_SECRET || cfg.SESSION_SECRET.length < 32) {
      pushCheck("session_secret", "fail", "SESSION_SECRET must be at least 32 characters");
    } else if (isWeakSecret(cfg.SESSION_SECRET)) {
      pushCheck(
        "session_secret",
        isProd ? "fail" : "warn",
        isProd
          ? "SESSION_SECRET uses a default, placeholder, or low-entropy value (rejected in production)"
          : "SESSION_SECRET looks like a placeholder or low-entropy value (replace before production)",
      );
    } else {
      pushCheck("session_secret", "pass", `strong secret configured (${cfg.SESSION_SECRET.length} chars)`);
    }

    // 3. SECRETS_ENCRYPTION_KEY check
    if (cfg.SECRETS_ENCRYPTION_KEY) {
      if (cfg.SECRETS_ENCRYPTION_KEY.length < 16 || isWeakSecret(cfg.SECRETS_ENCRYPTION_KEY)) {
        pushCheck(
          "secrets_encryption_key",
          isProd ? "fail" : "warn",
          "SECRETS_ENCRYPTION_KEY is too short or uses a weak placeholder value",
        );
      } else {
        pushCheck(
          "secrets_encryption_key",
          "pass",
          `dedicated key configured (${cfg.SECRETS_ENCRYPTION_KEY.length} chars)`,
        );
      }
    } else if (isProd || cfg.DATABASE_URL) {
      pushCheck(
        "secrets_encryption_key",
        "warn",
        "SECRETS_ENCRYPTION_KEY is unset; deriving connector encryption key from SESSION_SECRET",
      );
    } else {
      pushCheck("secrets_encryption_key", "pass", "optional in local file-store dev mode");
    }

    // 4. APP_URL validation
    try {
      const appUrl = new URL(cfg.APP_URL);
      const host = appUrl.hostname.toLowerCase();
      if (appUrl.protocol !== "http:" && appUrl.protocol !== "https:") {
        pushCheck("app_url", "fail", "APP_URL must use http:// or https://");
      } else if (isProd && LOOPBACK_HOSTS.has(host)) {
        pushCheck(
          "app_url",
          "fail",
          `APP_URL must not point to loopback host "${host}" in production`,
        );
      } else if (isProd && appUrl.protocol !== "https:") {
        pushCheck(
          "app_url",
          "warn",
          `APP_URL uses http:// in production (${safeEndpointSummary(cfg.APP_URL)}); https:// recommended for Secure cookies & OIDC`,
        );
      } else {
        pushCheck("app_url", "pass", safeEndpointSummary(cfg.APP_URL));
      }
    } catch {
      pushCheck("app_url", "fail", "APP_URL is not a valid URL");
    }

    // 5. Writable data directories
    const checkDir = options.checkDirWritable ?? defaultCheckDirWritable;
    const dirs: [string, string][] = [
      ["REPORTS_DIR", cfg.REPORTS_DIR],
      ["REPORT_DEFINITIONS_DIR", cfg.REPORT_DEFINITIONS_DIR],
      ["DATA_MODEL_DIR", cfg.DATA_MODEL_DIR],
      ["DASHBOARDS_DIR", cfg.DASHBOARDS_DIR],
      ["SETTINGS_DIR", cfg.SETTINGS_DIR],
    ];
    for (const [label, dirPath] of dirs) {
      try {
        await checkDir(dirPath);
        pushCheck(`dir:${label}`, "pass", `writable (${path.resolve(dirPath)})`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        pushCheck(`dir:${label}`, "fail", `not writable (${path.resolve(dirPath)}): ${msg}`);
      }
    }

    // 6. Optional / flagged PostgreSQL check
    if (!options.skipConnections && (options.checkDb || cfg.DATABASE_URL)) {
      if (!cfg.DATABASE_URL) {
        pushCheck("postgres", "fail", "--check-db specified but DATABASE_URL is not configured");
      } else {
        const probeDb = options.probeDb ?? defaultProbeDb;
        try {
          const info = await probeDb(cfg.DATABASE_URL);
          const ver = info.version ? `PostgreSQL ${info.version}` : "connected";
          const mig =
            info.migrationsCount === null || info.migrationsCount === undefined
              ? "migrations pending"
              : `${info.migrationsCount} migrations applied`;
          pushCheck("postgres", "pass", `${safeEndpointSummary(cfg.DATABASE_URL)} (${ver}, ${mig})`);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          pushCheck("postgres", "fail", `${safeEndpointSummary(cfg.DATABASE_URL)}: ${msg}`);
        }
      }
    } else if (options.skipConnections && cfg.DATABASE_URL) {
      pushCheck("postgres", "pass", `skipped (${safeEndpointSummary(cfg.DATABASE_URL)})`);
    }

    // 7. Optional / flagged ClickHouse check
    if (!options.skipConnections && (options.checkClickHouse || cfg.CLICKHOUSE_URL)) {
      if (!cfg.CLICKHOUSE_URL) {
        pushCheck("clickhouse", "fail", "--check-clickhouse specified but CLICKHOUSE_URL is not configured");
      } else {
        const probeCh = options.probeClickHouse ?? defaultProbeClickHouse;
        try {
          const info = await probeCh({
            url: cfg.CLICKHOUSE_URL,
            database: cfg.CLICKHOUSE_DATABASE,
            username: cfg.CLICKHOUSE_USER,
            password: cfg.CLICKHOUSE_PASSWORD,
            timeoutMs: cfg.CUBE_SQL_TIMEOUT_MS,
          });
          const ver = info.version ? `ClickHouse ${info.version}` : "connected";
          pushCheck(
            "clickhouse",
            "pass",
            `${safeEndpointSummary(cfg.CLICKHOUSE_URL)} db=${cfg.CLICKHOUSE_DATABASE} (${ver})`,
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          pushCheck("clickhouse", "fail", `${safeEndpointSummary(cfg.CLICKHOUSE_URL)}: ${msg}`);
        }
      }
    } else if (options.skipConnections && cfg.CLICKHOUSE_URL) {
      pushCheck("clickhouse", "pass", `skipped (${safeEndpointSummary(cfg.CLICKHOUSE_URL)})`);
    }
  }

  const summary = summarize(checks);
  return {
    ok: summary.fail === 0,
    nodeEnv,
    checks,
    summary,
  };
}

/** Formats preflight results cleanly with zero secret values. */
export function formatPreflightReport(result: PreflightResult): string {
  const lines = [`Preflight (${result.nodeEnv}): ${result.ok ? "READY" : "FAILED"} (${result.summary.pass} pass, ${result.summary.warn} warn, ${result.summary.fail} fail)`];
  for (const c of result.checks) {
    const tag = c.status === "pass" ? "ok  " : c.status === "warn" ? "warn" : "FAIL";
    lines.push(`${tag} – ${c.name}: ${c.detail}`);
  }
  return lines.join("\n");
}

function parseCliFlags(argv: readonly string[]): {
  skipConnections: boolean;
  checkDb: boolean;
  checkClickHouse: boolean;
  json: boolean;
} {
  return {
    skipConnections: argv.includes("--skip-connections"),
    checkDb: argv.includes("--check-db"),
    checkClickHouse: argv.includes("--check-clickhouse"),
    json: argv.includes("--json"),
  };
}

async function main(): Promise<void> {
  const { loadEnvConfig } = await import("@next/env");
  loadEnvConfig(process.cwd());

  const flags = parseCliFlags(process.argv.slice(2));
  const result = await runPreflight({
    skipConnections: flags.skipConnections,
    checkDb: flags.checkDb,
    checkClickHouse: flags.checkClickHouse,
  });

  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(formatPreflightReport(result));
  }

  if (!result.ok) {
    process.exitCode = 1;
  }
}

const entryArg = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : "";
if (entryArg && import.meta.url.toLowerCase() === entryArg.toLowerCase()) {
  main().catch((err) => {
    const secrets = collectSecretsFromEnv(process.env);
    const msg = err instanceof Error ? err.message : String(err);
    console.error(redactSecrets(msg, secrets));
    process.exit(1);
  });
}
