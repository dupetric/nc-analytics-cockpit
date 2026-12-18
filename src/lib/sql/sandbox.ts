import "server-only";
import { createHmac } from "node:crypto";
import type { ClickHouseClient } from "@clickhouse/client";
import { getConfig } from "@/lib/config";
import { createClickHouseClient, getClickHouseClient, isClickHouseConfigured } from "@/lib/db/clickhouse";
import { ensureClickHouseSilverTable, ensureClickHouseSource } from "@/lib/cube/clickhouse-store";
import { BUILTIN_DEFINITIONS } from "@/lib/cube/builtin";
import { cubeFromDefinition, type ColumnMapping, type CubeDefinition, type DateFormat } from "@/lib/cube/definition";
import { ensureCubes, listDefinitions, loadSourceTable } from "@/lib/cube/definition-store";
import { quoteColumn, quoteIdent, type TypedColumnsMap } from "@/lib/cube/exec/clickhouse/compile";
import { SAMPLE_SOURCE } from "@/lib/cube/dataset";
import { canSeePerPersonIn, isAdmin } from "@/lib/roles";
import type { User } from "@/lib/session";

/**
 * ClickHouse 24.8 SQL Sandbox Provisioner & Curated View Layer.
 *
 * Security architecture:
 *  - Dedicated deny-by-default ClickHouse users locked to `cockpit_sql_profile`
 *    (`readonly = 1 CONST`, zero changeable settings, zero `system.*` grants,
 *    zero `SOURCES` grants, strict CPU/RAM/scan/result/concurrency caps).
 *  - Isolated per-scope databases containing typed `SQL SECURITY DEFINER` views:
 *      * `analytics_sql`             -> non-personal cubes only (personal cols omitted)
 *      * `analytics_sql_admin`       -> all cubes (non-personal + personal, all teams)
 *      * `analytics_sql_scope_<t>`   -> non-personal cubes (all rows) + personal cubes
 *                                       immutably filtered to `team IN (<t>)`
 *  - Users write portable unqualified view names (`SELECT * FROM eingang`), which
 *    resolve against their scope database automatically. No mutable session settings
 *    (`CHANGEABLE_IN_READONLY`) are ever used for security boundaries.
 */

export type SqlViewer = Pick<User, "sub" | "role" | "teams" | "memberships">;

export type SqlScopeDescriptor = {
  /** Scope key for caching (`readonly` | `admin` | `scope_<teams>`). */
  key: string;
  /** ClickHouse sandbox username (`cockpit_sql_*`). */
  username: string;
  /** Default ClickHouse database containing only the views this scope may read. */
  database: string;
  /** Allowed teams for personal cubes: `null` = all (admin), `[]` = none, `[...]` = scoped teams. */
  personalTeams: string[] | null;
};

export type SqlViewColumnInfo = {
  name: string;
  type: string;
  role: ColumnMapping["role"];
  label: string;
  description?: string;
};

export type SqlViewInfo = {
  /** Unqualified view name used in SQL (`FROM <name>`). */
  name: string;
  label: string;
  description: string;
  perPerson: boolean;
  /** Non-null when this personal view is team-scoped for the current viewer. */
  scopedTeams: string[] | null;
  columns: SqlViewColumnInfo[];
  sampleQuery: string;
};

const PROFILE_NAME = "cockpit_sql_profile";
const QUOTA_NAME = "cockpit_sql_quota";
const BASE_DB_NON_PERSONAL = "analytics_sql";
const BASE_DB_ADMIN = "analytics_sql_admin";

let profileReady = false;
let viewsStamp = "";
const syncedScopes = new Map<string, string>();
const scopeClients = new Map<string, ClickHouseClient>();
let syncInFlight: Promise<void> | null = null;

function sqlStringLiteral(val: string): string {
  return `'${val.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;
}

/** Deterministic, non-hardcoded password for a ClickHouse sandbox user derived from SESSION_SECRET. */
function deriveSandboxPassword(username: string): string {
  const secret = getConfig().SESSION_SECRET;
  const hex = createHmac("sha256", secret).update(`cockpit-ch-sql-v1:${username}`).digest("hex");
  return `Ch_${hex.slice(0, 32)}`;
}

/** Resolves the immutable ClickHouse sandbox scope for any authenticated cockpit viewer. */
export function resolveSqlScope(viewer: SqlViewer): SqlScopeDescriptor {
  if (isAdmin(viewer.role)) {
    return {
      key: "admin",
      username: "cockpit_sql_admin_ro",
      database: BASE_DB_ADMIN,
      personalTeams: null,
    };
  }
  const teams = [...new Set(viewer.teams.filter((t) => canSeePerPersonIn(viewer, [t])))]
    .map((t) => t.toLowerCase().replace(/[^a-z0-9_]/g, ""))
    .filter(Boolean)
    .sort();

  if (teams.length === 0) {
    return {
      key: "readonly",
      username: "cockpit_sql_readonly",
      database: BASE_DB_NON_PERSONAL,
      personalTeams: [],
    };
  }

  const suffix = teams.join("_").slice(0, 36);
  return {
    key: `scope_${suffix}`,
    username: `cockpit_sql_scope_${suffix}`,
    database: `analytics_sql_scope_${suffix}`,
    personalTeams: teams,
  };
}

/** Sanitizes a cube/view identifier for ClickHouse (`a-z0-9_`). */
export function sqlViewNameForCube(cubeId: string): string {
  const clean = cubeId
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 52);
  return clean && /^[a-z_]/.test(clean) ? clean : `v_${clean || "cube"}`;
}

function sqlColumnAlias(col: ColumnMapping): string {
  const raw = (col.key ?? col.column).trim();
  const clean = raw
    .replace(/[^A-Za-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 60);
  if (clean && /^[A-Za-z_]/.test(clean)) return clean;
  return `col_${clean || "field"}`;
}

function dateViewExpr(col: string, format?: DateFormat, typedColumns?: TypedColumnsMap): string {
  const q = quoteColumn(col);
  if (typedColumns?.[col] === "date32") return q;
  const s = `nullIf(trimBoth(toString(${q})), '')`;
  switch (format) {
    case "unix":
      return `if(isNull(toInt64OrNull(${s})), CAST(NULL, 'Nullable(Date32)'), toDate32(toDateTime(toInt64OrNull(${s}), 'UTC')))`;
    case "unixms":
      return `if(isNull(toInt64OrNull(${s})), CAST(NULL, 'Nullable(Date32)'), toDate32(toDateTime(intDiv(toInt64OrNull(${s}), 1000), 'UTC')))`;
    case "dmy":
      return `toDate32OrNull(parseDateTimeBestEffortOrNull(${s}, 'UTC'))`;
    case "mdy":
      return `toDate32OrNull(parseDateTimeBestEffortUSOrNull(${s}, 'UTC'))`;
    case "ymd":
    case undefined:
      return `toDate32OrNull(substring(${s}, 1, 10))`;
  }
}

function numberViewExpr(col: ColumnMapping, typedColumns?: TypedColumnsMap): string {
  const q = quoteColumn(col.column);
  const base =
    typedColumns?.[col.column] === "float64"
      ? q
      : `toFloat64OrNull(replaceAll(trimBoth(toString(${q})), ',', '.'))`;
  if (!col.scale) return base;
  const factor = Number(col.scale.by);
  if (!Number.isFinite(factor) || factor === 0) return base;
  return col.scale.op === "mul" ? `(${base} * ${factor})` : `(${base} / ${factor})`;
}

function textViewExpr(col: ColumnMapping): string {
  const q = quoteColumn(col.column);
  const base = `trimBoth(toString(${q}))`;
  const tp = col.textPart;
  if (!tp) return base;
  switch (tp.mode) {
    case "first":
      return `substringUTF8(${base}, 1, ${Math.max(1, Math.min(999, Number(tp.arg) || 1))})`;
    case "last":
      return `substringUTF8(${base}, -${Math.max(1, Math.min(999, Number(tp.arg) || 1))})`;
    case "before": {
      const sep = sqlStringLiteral(tp.arg);
      return `if(positionUTF8(${base}, ${sep}) > 0, trimBoth(substringUTF8(${base}, 1, positionUTF8(${base}, ${sep}) - 1)), ${base})`;
    }
    case "after": {
      const sep = sqlStringLiteral(tp.arg);
      return `if(positionUTF8(${base}, ${sep}) > 0, trimBoth(substringUTF8(${base}, positionUTF8(${base}, ${sep}) + lengthUTF8(${sep}))), '')`;
    }
  }
}

function rowFilterSql(def: CubeDefinition): string | null {
  const rf = def.rowFilter;
  if (!rf) return null;
  const q = quoteColumn(rf.column);
  const s = `trimBoth(toString(${q}))`;
  switch (rf.op) {
    case "empty":
      return `${s} = ''`;
    case "notEmpty":
      return `${s} != ''`;
    case "equals":
      return `${s} = ${sqlStringLiteral(rf.value ?? "")}`;
  }
}

type ViewProjection = {
  sqlExpr: string;
  info: SqlViewColumnInfo;
};

/** Builds clean typed column projections for a CubeDefinition, omitting personal columns unless explicitly allowed. */
function buildViewProjections(
  def: CubeDefinition,
  includePersonal: boolean,
  typedColumns?: TypedColumnsMap,
): ViewProjection[] {
  const seen = new Set<string>();
  const out: ViewProjection[] = [];

  for (const col of def.columns) {
    if (col.role === "ignore") continue;
    if (col.personal && !includePersonal) continue;

    let alias = sqlColumnAlias(col);
    if (seen.has(alias.toLowerCase())) {
      let suffix = 2;
      while (seen.has(`${alias}_${suffix}`.toLowerCase())) suffix += 1;
      alias = `${alias}_${suffix}`;
    }
    seen.add(alias.toLowerCase());

    let expr: string;
    let chType: string;
    if (col.role === "date") {
      expr = dateViewExpr(col.column, col.dateFormat, typedColumns);
      chType = "Nullable(Date32)";
    } else if (col.role === "measure") {
      expr = numberViewExpr(col, typedColumns);
      chType = "Nullable(Float64)";
    } else {
      expr = textViewExpr(col);
      chType = "String";
    }

    out.push({
      sqlExpr: `${expr} AS ${quoteIdent(alias)}`,
      info: {
        name: alias,
        type: chType,
        role: col.role,
        label: col.label ?? col.key ?? col.column,
        ...(col.description ? { description: col.description } : {}),
      },
    });
  }
  return out;
}

function buildSampleQuery(viewName: string, columns: readonly SqlViewColumnInfo[]): string {
  const dim = columns.find((c) => c.role === "dimension" || c.role === "team");
  const date = columns.find((c) => c.role === "date");
  const measure = columns.find((c) => c.role === "measure");
  if (date) {
    const agg = measure ? `round(avg(${measure.name}), 2) AS avg_${measure.name}` : `count() AS rows_total`;
    return [
      `SELECT`,
      `  toStartOfMonth(${date.name}) AS monat,`,
      `  count() AS anzahl${measure ? `,\n  ${agg}` : ""}`,
      `FROM ${viewName}`,
      `WHERE ${date.name} IS NOT NULL`,
      `GROUP BY monat`,
      `ORDER BY monat ASC`,
    ].join("\n");
  }
  if (dim) {
    const agg = measure ? `round(sum(${measure.name}), 2) AS sum_${measure.name}` : `count() AS anzahl`;
    return [
      `SELECT`,
      `  ${dim.name},`,
      `  ${agg}`,
      `FROM ${viewName}`,
      `GROUP BY ${dim.name}`,
      `ORDER BY 2 DESC`,
      `LIMIT 20`,
    ].join("\n");
  }
  return `SELECT *\nFROM ${viewName}\nLIMIT 50`;
}

/** Loads all active cube definitions (built-in + custom) and ensures their ClickHouse Silver tables exist. */
async function loadSyncedCubeDefs(): Promise<
  Array<{
    def: CubeDefinition;
    perPerson: boolean;
    viewName: string;
    targetDb: string;
    targetTable: string;
    typedColumns?: TypedColumnsMap;
    teamColumn: string | null;
    stamp: string;
  }>
> {
  await ensureCubes();
  const stored = await listDefinitions();
  const byId = new Map<string, CubeDefinition>();
  for (const d of BUILTIN_DEFINITIONS) byId.set(d.id, d);
  for (const d of stored) byId.set(d.id, d);

  const results: Array<{
    def: CubeDefinition;
    perPerson: boolean;
    viewName: string;
    targetDb: string;
    targetTable: string;
    typedColumns?: TypedColumnsMap;
    teamColumn: string | null;
    stamp: string;
  }> = [];

  for (const def of byId.values()) {
    const table = await loadSourceTable(def.source);
    if (!table) continue;
    const stamp = `${table.info.asOf}|${table.info.rowCount}`;
    const bronzeTarget = await ensureClickHouseSource({
      sourceId: table.info.id,
      columns: table.info.columns,
      rowCount: table.info.rowCount,
      stamp,
      explicitTarget: table.info.clickhouse,
      loadRows: () => table.rows,
    });
    const target = await ensureClickHouseSilverTable({
      def,
      bronzeTarget,
      sourceColumns: table.info.columns,
      bronzeStamp: stamp,
      isExternalClickHouse: table.info.kind === "clickhouse",
    });
    const cube = cubeFromDefinition(def);
    const teamCol = def.columns.find((c) => c.role === "team")?.column ?? null;
    results.push({
      def,
      perPerson: Boolean(cube.perPerson),
      viewName: sqlViewNameForCube(def.id),
      targetDb: target.database ?? "analytics",
      targetTable: target.table,
      ...(target.typedColumns ? { typedColumns: target.typedColumns } : {}),
      teamColumn: teamCol,
      stamp: `${def.id}:${target.table}:${stamp}:${def.columns.length}:${table.info.id === SAMPLE_SOURCE.id ? "s" : "c"}`,
    });
  }

  return results;
}

/** Ensures the immutable `cockpit_sql_profile` and `cockpit_sql_quota` exist in ClickHouse 24.8. */
async function ensureProfileAndQuota(adminClient: ClickHouseClient): Promise<void> {
  if (profileReady) return;
  const cfg = getConfig();
  const maxExecSec = Math.max(5, Math.min(30, Math.ceil(cfg.CUBE_SQL_TIMEOUT_MS / 1000)));

  await adminClient.command({
    query: `
      CREATE SETTINGS PROFILE OR REPLACE ${quoteIdent(PROFILE_NAME)} SETTINGS
        readonly = 1 CONST,
        allow_ddl = 0 CONST,
        allow_introspection_functions = 0 CONST,
        cancel_http_readonly_queries_on_client_close = 1 CONST,
        max_execution_time = ${maxExecSec} CONST,
        timeout_overflow_mode = 'throw' CONST,
        max_memory_usage = 1073741824 CONST,
        max_rows_to_read = 50000000 CONST,
        read_overflow_mode = 'throw' CONST,
        max_result_rows = 5001 CONST,
        result_overflow_mode = 'break' CONST,
        max_result_bytes = 26214400 CONST,
        max_columns_to_read = 100 CONST,
        max_ast_depth = 100 CONST,
        max_ast_elements = 20000 CONST,
        max_expanded_ast_elements = 50000 CONST,
        max_subquery_depth = 16 CONST,
        max_query_size = 65536 CONST,
        max_threads = 4 CONST,
        max_concurrent_queries_for_user = 4 CONST
    `,
  });

  await adminClient.command({
    query: `
      CREATE QUOTA OR REPLACE ${quoteIdent(QUOTA_NAME)}
      KEYED BY user_name
      FOR INTERVAL 1 HOUR MAX queries = 300, read_rows = 1000000000
      TO ALL EXCEPT ${quoteIdent(cfg.CLICKHOUSE_USER || "default")}
    `,
  });

  profileReady = true;
}

/** Ensures the scope's ClickHouse database, curated `SQL SECURITY DEFINER` views, and deny-by-default user exist. */
export async function ensureSqlSandboxForScope(scope: SqlScopeDescriptor): Promise<{
  client: ClickHouseClient;
  views: SqlViewInfo[];
}> {
  if (!isClickHouseConfigured()) {
    throw new Error("ClickHouse ist nicht konfiguriert (CLICKHOUSE_URL fehlt).");
  }

  // Serialize concurrent bootstrap/view-sync runs cleanly
  while (syncInFlight) {
    await syncInFlight;
  }

  const adminClient = getClickHouseClient();
  const defs = await loadSyncedCubeDefs();
  const currentStamp = defs.map((d) => d.stamp).sort().join("|");

  const needsSync = !profileReady || viewsStamp !== currentStamp || syncedScopes.get(scope.key) !== currentStamp;

  if (needsSync) {
    const run = (async () => {
      await ensureProfileAndQuota(adminClient);

      const dbIdent = quoteIdent(scope.database);
      const userIdent = quoteIdent(scope.username);
      const password = deriveSandboxPassword(scope.username);

      await adminClient.command({ query: `CREATE DATABASE IF NOT EXISTS ${dbIdent}` });

      // Ensure every authorized cube view exists in this scope's database with SQL SECURITY DEFINER
      const validViewNames = new Set<string>();
      for (const item of defs) {
        const allowPersonal = scope.personalTeams === null || scope.personalTeams.length > 0;
        if (item.perPerson && !allowPersonal) continue;

        const projections = buildViewProjections(item.def, item.perPerson && allowPersonal, item.typedColumns);
        if (projections.length === 0) continue;

        const whereParts: string[] = [];
        const rf = rowFilterSql(item.def);
        if (rf) whereParts.push(`(${rf})`);

        // For non-admin team-scoped personal cubes, bake immutable team isolation directly into the DEFINER view!
        if (item.perPerson && scope.personalTeams !== null) {
          if (!item.teamColumn || scope.personalTeams.length === 0) {
            whereParts.push("1 = 0");
          } else {
            const teamList = scope.personalTeams.map(sqlStringLiteral).join(", ");
            whereParts.push(`lowerUTF8(trimBoth(toString(${quoteColumn(item.teamColumn)}))) IN (${teamList})`);
          }
        }

        const whereSql = whereParts.length > 0 ? `\nWHERE ${whereParts.join(" AND ")}` : "";
        const fqView = `${dbIdent}.${quoteIdent(item.viewName)}`;
        const fqTarget = `${quoteIdent(item.targetDb)}.${quoteIdent(item.targetTable)}`;

        await adminClient.command({
          query: `
            CREATE OR REPLACE VIEW ${fqView}
            DEFINER = CURRENT_USER SQL SECURITY DEFINER AS
            SELECT
              ${projections.map((p) => p.sqlExpr).join(",\n              ")}
            FROM ${fqTarget}${whereSql}
          `,
        });
        validViewNames.add(item.viewName);
      }

      // Drop stale views removed from cube definitions so deleted/privatized cubes cannot linger
      const existingRows = await adminClient.query({
        query: `SELECT name FROM system.tables WHERE database = {db:String} AND engine = 'View'`,
        query_params: { db: scope.database },
        format: "JSONEachRow",
      });
      const existing = (await existingRows.json<{ name: string }>()) as Array<{ name: string }>;
      for (const row of existing) {
        if (!validViewNames.has(row.name)) {
          await adminClient.command({ query: `DROP VIEW IF EXISTS ${dbIdent}.${quoteIdent(row.name)}` });
        }
      }

      // Provision the dedicated deny-by-default sandbox user locked to cockpit_sql_profile
      await adminClient.command({
        query: `
          CREATE USER OR REPLACE ${userIdent}
          IDENTIFIED WITH sha256_password BY ${sqlStringLiteral(password)}
          SETTINGS PROFILE ${quoteIdent(PROFILE_NAME)}
        `,
      });
      await adminClient.command({ query: `REVOKE ALL ON *.* FROM ${userIdent}` });
      await adminClient.command({ query: `GRANT SELECT ON ${dbIdent}.* TO ${userIdent}` });

      viewsStamp = currentStamp;
      syncedScopes.set(scope.key, currentStamp);
    })();

    syncInFlight = run;
    try {
      await run;
    } finally {
      syncInFlight = null;
    }
  }

  // Build authorized view metadata catalog for the schema browser
  const views: SqlViewInfo[] = [];
  const allowPersonal = scope.personalTeams === null || scope.personalTeams.length > 0;
  for (const item of defs) {
    if (item.perPerson && !allowPersonal) continue;
    const projections = buildViewProjections(item.def, item.perPerson && allowPersonal, item.typedColumns);
    if (projections.length === 0) continue;
    const columns = projections.map((p) => p.info);
    views.push({
      name: item.viewName,
      label: item.def.label,
      description: item.def.description,
      perPerson: item.perPerson,
      scopedTeams: item.perPerson ? scope.personalTeams : null,
      columns,
      sampleQuery: buildSampleQuery(item.viewName, columns),
    });
  }

  // Reuse pooled sandbox ClickHouseClient pinned to this scope's user & default database
  let client = scopeClients.get(scope.key);
  if (!client) {
    const cfg = getConfig();
    client = createClickHouseClient({
      url: cfg.CLICKHOUSE_URL!,
      database: scope.database,
      username: scope.username,
      password: deriveSandboxPassword(scope.username),
      timeoutMs: cfg.CUBE_SQL_TIMEOUT_MS,
      compression: { response: false, request: false },
    });
    scopeClients.set(scope.key, client);
  }

  return { client, views };
}

/** Forces re-sync of curated SQL views (call after adding/editing/deleting a cube or source). */
export function invalidateSqlSandboxCache(): void {
  viewsStamp = "";
  syncedScopes.clear();
}

/** Returns the authorized SQL views & typed columns for the viewer's Schema Browser. */
export async function listSqlSchemaForViewer(viewer: SqlViewer): Promise<{
  configured: boolean;
  database: string;
  scope: SqlScopeDescriptor;
  views: SqlViewInfo[];
}> {
  const scope = resolveSqlScope(viewer);
  if (!isClickHouseConfigured()) {
    return { configured: false, database: scope.database, scope, views: [] };
  }
  const { views } = await ensureSqlSandboxForScope(scope);
  return { configured: true, database: scope.database, scope, views };
}
