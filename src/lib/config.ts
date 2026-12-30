import { z } from "zod";
import { ROLES } from "./roles";

const csv = z
  .string()
  .optional()
  .transform((v) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean));

const optional = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() ? v.trim() : undefined));

const schema = z.object({
  APP_URL: z.string().url().default("http://localhost:3000"),
  SESSION_SECRET: z.string().min(32, "SESSION_SECRET must be at least 32 characters"),
  /** Optionale Schlüsselquelle für Secret-Encryption at rest (AES-256-GCM). Leer = SESSION_SECRET. */
  SECRETS_ENCRYPTION_KEY: optional,

  // oidc = Single Sign-On mit ADFS/Entra · local = einfacher Login (Benutzer + Passwort, users-Tabelle)
  // dev  = fester Dev-User (nur lokal, in production verweigert)
  AUTH_MODE: z.enum(["oidc", "local", "dev"]).default("oidc"),
  DEV_USER_NAME: z.string().default("Dev User"),
  DEV_USER_TEAMS: csv,
  DEV_USER_ROLE: z.enum(ROLES).default("admin"),
  /** bcrypt cost for local login password hashes (10–15). */
  LOCAL_BCRYPT_COST: z.coerce.number().int().min(10).max(15).default(12),

  OIDC_ISSUER: optional,
  OIDC_CLIENT_ID: optional,
  OIDC_CLIENT_SECRET: optional,
  OIDC_SCOPE: z.string().default("openid profile email"),
  OIDC_GROUPS_CLAIM: z.string().default("groups"),
  OIDC_END_SESSION: z
    .string()
    .optional()
    .transform((v) => v !== "false"),

  AUTH_GROUP_BASIC: optional,
  AUTH_GROUP_TECHNICAL: optional,
  AUTH_GROUP_ALL: optional,
  /** Optional AD group that grants the admin role (otherwise leads are teamleads/head_of). */
  AUTH_GROUP_ADMIN: optional,

  LLM_BASE_URL: z.string().url().default("https://llm-gateway.netcup.net/v1"),
  LLM_API_KEY: optional,
  LLM_MODEL_ASK: z.string().default("Qwen3.6-35B-A3B"),
  LLM_REASONING_ASK: optional,
  LLM_MODEL_REPORTS: z.string().default("DeepSeek-V4-Flash-0731"),
  LLM_REASONING_REPORTS: optional,

  TIDI_MODE: z.enum(["mock", "mcp"]).default("mock"),
  TIDI_MCP_URL: optional,
  TIDI_MCP_COMMAND: optional,
  TIDI_MCP_ARGS: z
    .string()
    .optional()
    .transform((v) => (v ?? "").split(" ").filter(Boolean)),
  TIDI_MCP_ALLOWED_TOOLS: csv,
  TIDI_BASE_URL: optional,
  TIDI_API_URL: optional,
  /** Personal access token, Bearer for both the REST API and the MCP server */
  TIDI_TOKEN: optional,
  /** TiDi team ids of the two cockpit teams (`npm run tidi:check` lists them) */
  TIDI_TEAM_ID_BASIC: optional,
  TIDI_TEAM_ID_TECHNICAL: optional,
  /** Data behind the question field: mock = sample data, api = TiDi REST API, mcp = TiDi MCP tools */
  ASK_TOOLS: z.enum(["mock", "api", "mcp"]).default("mock"),

  REPORTS_DIR: z.string().default("./data/reports"),
  /** Editor-Berichte (Issue #3): JSON-Ablage je Slug, immer beschrieben (DB zusätzlich). */
  REPORT_DEFINITIONS_DIR: z.string().default("./data/report-definitions"),
  /** Data model: uploaded source tables and cube definitions (column mappings). */
  DATA_MODEL_DIR: z.string().default("./data/data-model"),
  /** Dashboards: which saved reports are arranged on which page. */
  DASHBOARDS_DIR: z.string().default("./data/dashboards"),
  REPORTS_TOKEN: optional,

  /** PostgreSQL history store. Empty = JSON file fallback (REPORTS_DIR). */
  DATABASE_URL: optional,
  DATABASE_POOL_MAX: z.coerce.number().int().positive().default(10),

  // ── Analytics OLAP Store (ClickHouse, Spec v2.0) ────────────────────────
  /** Optional ClickHouse HTTP URL (e.g. http://localhost:8123). Empty = in-memory cubes only. */
  CLICKHOUSE_URL: optional.refine((v) => !v || /^https?:\/\/.+/.test(v), "CLICKHOUSE_URL must be an http(s) URL"),
  /** Default ClickHouse database for analytical cube tables. */
  CLICKHOUSE_DATABASE: z
    .string()
    .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "CLICKHOUSE_DATABASE must be a valid SQL identifier")
    .default("analytics"),
  /** ClickHouse user for read-only analytical queries (readonly=1 enforced per query). */
  CLICKHOUSE_USER: optional,
  /** ClickHouse password (never logged). */
  CLICKHOUSE_PASSWORD: optional,
  /** Hard per-query execution timeout for external OLAP queries in milliseconds (1s–300s). */
  CUBE_SQL_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(300_000).default(30_000),

  // ── Production Data Pipeline & Outbound Security ────────────────────────
  /** Explicit internal hostnames allowed by outbound connectors (comma-separated). */
  OUTBOUND_ALLOW_HOSTS: csv,
  /** Explicit internal CIDR blocks allowed by outbound connectors (e.g. 10.20.0.0/16). */
  OUTBOUND_ALLOW_CIDRS: csv,
  /** Allow reading local files under public/ as data sources (default: true in dev/test, false in prod). */
  ALLOW_LOCAL_SOURCE_FILES: z
    .string()
    .optional()
    .transform((v) => (v === undefined ? process.env.NODE_ENV !== "production" : v === "true")),
  /** Max pages fetched per API/Jira sync run (preview tests stay capped at 20). */
  SOURCE_MAX_PAGES: z.coerce.number().int().min(1).max(5_000).default(200),
  /** Max cumulative response bytes per API/Jira sync run (default 64 MiB). */
  SOURCE_MAX_RESPONSE_BYTES: z.coerce.number().int().min(1_048_576).max(536_870_912).default(67_108_864),
  /** Polling interval for the standalone sync worker (`npm run worker`) in ms. */
  SYNC_WORKER_INTERVAL_MS: z.coerce.number().int().min(2_000).max(300_000).default(10_000),

  // ── Branding (Whitelabel, Issue #17) ────────────────────────────────────
  BRAND_NAME: z.string().default("Analytics Cockpit"),
  BRAND_SUB: z.string().default("Cockpit"),
  BRAND_DESCRIPTION: z.string().default("Analytics und Berichte"),
  /** Logo/Favicon (Pfad unter /public). */
  BRAND_LOGO: z.string().default("/logo.svg"),
  /** Optionales Favicon (lokaler Pfad unter /public, z. B. /favicon.svg). */
  BRAND_FAVICON: optional,
  /** Optional: Repo-/Quellcode-URL; ohne Wert werden keine externen Links angezeigt. */
  BRAND_REPO_URL: optional,
  /** Optional: Support-E-Mail-Adresse für Login-/Fehlerseiten und Info-Bereich. */
  BRAND_SUPPORT_EMAIL: optional,
  /** Optional: Support-Portal-URL (http/https). */
  BRAND_SUPPORT_URL: optional,
  /** Optional: Impressum-URL (http/https). */
  BRAND_IMPRINT_URL: optional,
  /** Optional: Datenschutz-URL (http/https). */
  BRAND_PRIVACY_URL: optional,
  /** Optional: Copyright-Hinweis (max. 160 Zeichen). */
  BRAND_COPYRIGHT: optional,
  /** Corporate design of the whole interface: anexia (default) or netcup. Overridable in Settings → Design. */
  BRAND_DESIGN: z.enum(["netcup", "anexia"]).default("anexia"),
  /** Settings stored as files when no database is configured (e.g. the chosen design). */
  SETTINGS_DIR: z.string().default("./data/settings"),

  // ── Optional SMTP Delivery for Scheduled Digests & Threshold Alerts ─────
  SMTP_HOST: optional,
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  SMTP_USER: optional,
  SMTP_PASSWORD: optional,
  SMTP_FROM: optional,
  SMTP_SECURE: z
    .string()
    .optional()
    .transform((v) => v === "true"),
});

export type Config = z.infer<typeof schema>;

let cached: Config | undefined;

export function getConfig(): Config {
  if (cached) return cached;
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid configuration – ${issues}`);
  }
  const cfg = parsed.data;
  if (cfg.AUTH_MODE === "dev" && process.env.NODE_ENV === "production") {
    throw new Error("AUTH_MODE=dev is not allowed in production");
  }
  if (cfg.AUTH_MODE === "local" && !cfg.DATABASE_URL) {
    throw new Error(
      "AUTH_MODE=local requires DATABASE_URL – users are stored in the database (users table)",
    );
  }
  if (cfg.AUTH_MODE === "oidc" && (!cfg.OIDC_ISSUER || !cfg.OIDC_CLIENT_ID)) {
    throw new Error("AUTH_MODE=oidc requires OIDC_ISSUER and OIDC_CLIENT_ID");
  }
  if ((cfg.TIDI_MODE === "mcp" || cfg.ASK_TOOLS === "mcp") && !cfg.TIDI_MCP_URL && !cfg.TIDI_MCP_COMMAND) {
    throw new Error("TIDI_MODE=mcp / ASK_TOOLS=mcp require TIDI_MCP_URL or TIDI_MCP_COMMAND");
  }
  if (cfg.ASK_TOOLS === "api" && (!cfg.TIDI_API_URL || !cfg.TIDI_TOKEN)) {
    throw new Error("ASK_TOOLS=api requires TIDI_API_URL and TIDI_TOKEN");
  }
  cached = cfg;
  return cfg;
}
