import "server-only";
import { ensureClickHouseSource } from "@/lib/cube/clickhouse-store";
import { getCube } from "@/lib/cube/cubes";
import { SAMPLE_SOURCE, SAMPLE_TODAY } from "@/lib/cube/dataset";
import { ensureCubes, loadDefinition, loadSourceTable } from "@/lib/cube/definition-store";
import { compileClickHousePlan } from "@/lib/cube/exec/clickhouse/compile";
import { renderMainQuery } from "@/lib/cube/exec/clickhouse/render";
import { CUBE_LIMITS, MEASURES_DIM, prepareCubeQuery, type AnyCubeQuery } from "@/lib/cube/query";
import { cubeScope } from "@/lib/cube/resolve";
import { isTimeLevelKey, todayBerlin } from "@/lib/cube/time";
import { isClickHouseConfigured } from "@/lib/db/clickhouse";
import { sqlViewNameForCube, type SqlViewer } from "./sandbox";

/**
 * Generates both:
 *  1. `compiledSql`: the exact ClickHouse OLAP SQL produced by `exec/clickhouse`
 *     for a Visual Builder query (for transparency/debugging in "View SQL").
 *  2. `curatedSql`: clean, idiomatic, runnable ClickHouse SQL targeting the
 *     sandboxed curated view (`FROM <viewName>`) so clicking "Edit in SQL"
 *     gives analysts a readable starting query they can immediately run & extend.
 */

function formatBoundParam(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((v) => formatBoundParam(v)).join(", ")}]`;
  }
  if (typeof value === "number") return String(value);
  return `'${String(value).replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;
}

function interpolateForDisplay(sql: string, params: Record<string, unknown>): string {
  const filled = sql.replace(/\{([a-zA-Z0-9_]+):[^}]+\}/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(params, name) ? formatBoundParam(params[name]) : match,
  );
  // Add readable line breaks before top-level SQL clauses when compiled SQL is single-line
  return filled
    .replace(/\s+(FROM|WHERE|GROUP BY|HAVING|ORDER BY|LIMIT)\s+/g, "\n$1 ")
    .replace(/,\s+(?=[a-zA-Z_`("])/g, ",\n  ");
}

function timeBucketSql(dateCol: string, levelKey: string): { expr: string; alias: string } {
  switch (levelKey) {
    case "Jahr":
      return { expr: `toYear(${dateCol})`, alias: "jahr" };
    case "Quartal":
      return { expr: `concat(toString(toYear(${dateCol})), '-Q', toString(toQuarter(${dateCol})))`, alias: "quartal" };
    case "Monat":
      return { expr: `toStartOfMonth(${dateCol})`, alias: "monat" };
    case "Zeit":
    case "IsoWoche":
      return { expr: `toStartOfWeek(${dateCol}, 1)`, alias: "woche" };
    case "Tag":
      return { expr: dateCol, alias: "tag" };
    case "Wochentag":
      return { expr: `toDayOfWeek(${dateCol})`, alias: "wochentag" };
    default:
      return { expr: `toStartOfMonth(${dateCol})`, alias: "monat" };
  }
}

export async function inspectBuilderSqlForViewer(
  viewer: SqlViewer,
  cubeId: string,
  query: AnyCubeQuery,
): Promise<
  | { ok: true; viewName: string; compiledSql: string; curatedSql: string }
  | { ok: false; error: string }
> {
  if (!isClickHouseConfigured()) {
    return { ok: false, error: "ClickHouse ist nicht konfiguriert." };
  }
  await ensureCubes();
  const scope = cubeScope(viewer, cubeId);
  if ("error" in scope) return { ok: false, error: scope.error };

  const def = await loadDefinition(cubeId);
  const cube = getCube(cubeId);
  if (!def || !cube) {
    return { ok: false, error: `Unbekannter Cube „${cubeId}“.` };
  }

  const table = await loadSourceTable(def.source);
  if (!table) {
    return { ok: false, error: "Die Quelldaten für diesen Cube sind nicht verfügbar." };
  }

  const stamp = `${table.info.asOf}|${table.info.rowCount}`;
  const target = await ensureClickHouseSource({
    sourceId: table.info.id,
    columns: table.info.columns,
    rowCount: table.info.rowCount,
    stamp,
    explicitTarget: table.info.clickhouse,
    loadRows: () => table.rows,
  });

  const prep = prepareCubeQuery(cube, query);
  if (!prep.ok) {
    return { ok: false, error: prep.error };
  }
  const { query: v2, calc, calcMembers } = prep.prepared;
  const today = table.info.id === SAMPLE_SOURCE.id ? SAMPLE_TODAY : todayBerlin();
  const plan = compileClickHousePlan(def, target, {
    cube,
    query: v2,
    calc,
    calcMembers,
    teams: scope.teams,
    today,
    budget: {
      maxTupleLookups: CUBE_LIMITS.v2.maxTupleLookups,
      maxCells: CUBE_LIMITS.v2.maxCells,
      maxRows: v2.compat === "v1" ? CUBE_LIMITS.maxRows : CUBE_LIMITS.v2.maxRows,
    },
  });
  const main = renderMainQuery(plan);
  const compiledSql = interpolateForDisplay(main.sql, main.params);

  // Build clean human-readable starter SQL against the curated sandbox view
  const viewName = sqlViewNameForCube(def.id);
  const firstDateCol = def.columns.find((c) => c.role === "date");
  const dateAlias = firstDateCol ? (firstDateCol.key ?? firstDateCol.column).replace(/[^A-Za-z0-9_]+/g, "_") : null;

  const groupExprs: Array<{ expr: string; alias: string }> = [];
  const whereClauses: string[] = [];

  const findDimColumn = (dimKey: string) =>
    def.columns.find((c) => {
      if (dimKey === "Team" && c.role === "team") return true;
      const k = c.key ?? c.column;
      return k === dimKey || k.toLowerCase() === dimKey.toLowerCase() || c.column.toLowerCase() === dimKey.toLowerCase();
    });

  const colAliasOf = (col: { key?: string; column: string }) => {
    const raw = (col.key ?? col.column).trim();
    const clean = raw.replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 60);
    return clean && /^[A-Za-z_]/.test(clean) ? clean : `col_${clean || "field"}`;
  };

  const allowPersonal = scope.teams === null || scope.teams.length > 0;

  for (const axisItem of [...v2.rows, ...v2.columns]) {
    if (axisItem.dim === MEASURES_DIM) continue;
    const spec = v2.dimensions[axisItem.dim];
    if (axisItem.dim === "Time" && dateAlias) {
      const level = spec?.level && isTimeLevelKey(spec.level) ? spec.level : "Monat";
      groupExprs.push(timeBucketSql(dateAlias, level));
      whereClauses.push(`${dateAlias} IS NOT NULL`);
    } else {
      const col = findDimColumn(axisItem.dim);
      if (col && (!col.personal || allowPersonal)) {
        const alias = colAliasOf(col);
        groupExprs.push({ expr: alias, alias });
      }
    }
  }

  // Carry over explicit member page filters into WHERE when possible
  for (const pageDim of v2.pages ?? []) {
    if (pageDim === MEASURES_DIM || pageDim === "Time") continue;
    const spec = v2.dimensions[pageDim];
    const memberKeys = (spec?.members ?? []).filter((m): m is { t: "m"; k: string; l?: string } => m.t === "m").map((m) => m.k);
    if (memberKeys.length === 0) continue;
    const col = findDimColumn(pageDim);
    if (!col || (col.personal && !allowPersonal)) continue;
    const alias = colAliasOf(col);
    const literals = memberKeys.map((k) => formatBoundParam(k)).join(", ");
    whereClauses.push(`${alias} IN (${literals})`);
  }

  // Selected base measures -> clean SQL aggregates
  const selectMeasures: string[] = [];
  for (const mKey of v2.measures) {
    const col = def.columns.find((c) => c.key === mKey);
    if (col?.role === "date") {
      const colAlias = (col.key ?? col.column).replace(/[^A-Za-z0-9_]+/g, "_");
      selectMeasures.push(`countIf(${colAlias} IS NOT NULL) AS ${colAlias}`);
    } else if (col?.role === "measure") {
      const colAlias = (col.key ?? col.column).replace(/[^A-Za-z0-9_]+/g, "_");
      const fn =
        col.aggregate === "avg"
          ? `round(avg(${colAlias}), 2)`
          : col.aggregate === "min"
            ? `min(${colAlias})`
            : col.aggregate === "max"
              ? `max(${colAlias})`
              : col.aggregate === "distinctCount"
                ? `uniqExact(${colAlias})`
                : `sum(${colAlias})`;
      selectMeasures.push(`${fn} AS ${colAlias}`);
    } else if (def.rowCount && def.rowCount.key === mKey) {
      selectMeasures.push(`count() AS ${mKey}`);
    }
  }
  if (selectMeasures.length === 0) {
    selectMeasures.push("count() AS anzahl");
  }

  const selectCols = [
    ...groupExprs.map((g) => (g.expr === g.alias ? g.alias : `${g.expr} AS ${g.alias}`)),
    ...selectMeasures,
  ];
  const lines = [
    `SELECT`,
    `  ${selectCols.join(",\n  ")}`,
    `FROM ${viewName}`,
  ];
  if (whereClauses.length > 0) {
    lines.push(`WHERE ${[...new Set(whereClauses)].join("\n  AND ")}`);
  }
  if (groupExprs.length > 0) {
    lines.push(`GROUP BY ${groupExprs.map((g) => g.alias).join(", ")}`);
    lines.push(`ORDER BY ${groupExprs[0]!.alias} ASC`);
  }
  lines.push(`LIMIT 200`);

  return {
    ok: true,
    viewName,
    compiledSql,
    curatedSql: lines.join("\n"),
  };
}
