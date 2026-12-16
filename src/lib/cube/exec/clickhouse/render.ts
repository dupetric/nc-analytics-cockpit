/**
 * Pure `ClickHousePlan` -> parameterized ClickHouse SQL renderer (Spec v2.0, 5.9.1).
 *
 * Security guarantee:
 *   - ZERO user values are interpolated into SQL strings; every value travels in `params`.
 *   - Every table/database identifier is re-validated via `quoteIdent` before rendering.
 *   - Emits SELECT statements only; never DML/DDL.
 *
 * PURE module: no `fs`, no `next/*`, importable from client, server and scripts.
 */

import { quoteIdent } from "./compile";
import type { ClickHousePlan, CompiledAxisDim, CompiledBaseMeasure, RenderedQuery } from "./plan";

function renderFromClause(plan: ClickHousePlan): { withClause: string; fromClause: string; tableRef: string } {
  const tableRef = plan.source.database
    ? `${quoteIdent(plan.source.database)}.${quoteIdent(plan.source.table)}`
    : quoteIdent(plan.source.table);
  const finalMod = plan.source.mode === "replacing" ? " FINAL" : "";

  if (!plan.unpivot) {
    return {
      withClause: "",
      fromClause: `FROM ${tableRef}${finalMod}`,
      tableRef,
    };
  }

  const tupleItems = plan.unpivot.dateColumns
    .map((dc) => `(${dc.parseExpr}, '${dc.column}')`)
    .join(", ");

  const withClause = `WITH arrayFilter(e -> isNotNull(e.1), [${tupleItems}]) AS _ch_events\n`;
  const fromClause = `FROM ${tableRef}${finalMod}\nARRAY JOIN _ch_events AS _ev`;
  return { withClause, fromClause, tableRef };
}

function renderMeasureSelects(measures: readonly CompiledBaseMeasure[]): string[] {
  const out: string[] = [];
  for (const m of measures) {
    out.push(`${m.aggExpr} AS ${quoteIdent(m.alias)}`);
    if (m.sumExpr && m.sumAlias) {
      out.push(`${m.sumExpr} AS ${quoteIdent(m.sumAlias)}`);
    }
    if (m.countExpr && m.countAlias) {
      out.push(`${m.countExpr} AS ${quoteIdent(m.countAlias)}`);
    }
  }
  return out;
}

function paramsMap(plan: ClickHousePlan): Record<string, string | number | readonly string[]> {
  const out: Record<string, string | number | readonly string[]> = {};
  for (const p of plan.params) {
    out[p.name] = p.value;
  }
  return out;
}

/**
 * Renders the primary `GROUP BY` aggregation statement (Spec 5.3.3).
 */
export function renderMainQuery(plan: ClickHousePlan): RenderedQuery {
  const { withClause, fromClause, tableRef } = renderFromClause(plan);
  const groupedDims: CompiledAxisDim[] = [...plan.rowDims, ...plan.colDims].filter((d) => !d.isAllOnly);

  const selectCols: string[] = [
    ...groupedDims.map((d) => `${d.keyExpr} AS ${quoteIdent(d.alias)}`),
    ...groupedDims.map((d) => `${d.orderExpr} AS ${quoteIdent(d.orderAlias)}`),
    ...renderMeasureSelects(plan.baseMeasures),
  ];

  const whereSql = plan.whereClauses.length > 0 ? `\nWHERE ${plan.whereClauses.join("\n  AND ")}` : "";
  const groupBySql =
    groupedDims.length > 0
      ? `\nGROUP BY ${groupedDims.map((d) => quoteIdent(d.alias)).join(", ")}`
      : "";
  const orderBySql =
    groupedDims.length > 0
      ? `\nORDER BY ${groupedDims.map((d) => `${quoteIdent(d.orderAlias)} ASC, ${quoteIdent(d.alias)} ASC`).join(", ")}`
      : "";
  const limitSql = groupedDims.length > 0 ? `\nLIMIT ${plan.maxGridRows}` : "";

  const sql = `${withClause}SELECT\n  ${selectCols.join(",\n  ")}\n${fromClause}${whereSql}${groupBySql}${orderBySql}${limitSql}`;

  return {
    sql,
    params: paramsMap(plan),
    debugSummary: {
      table: tableRef,
      rowDims: plan.rowDims.map((d) => d.level),
      colDims: plan.colDims.map((d) => d.level),
      measures: plan.baseMeasures.map((m) => m.key),
      hasUnpivot: Boolean(plan.unpivot),
      hasFinal: plan.source.mode === "replacing",
      paramCount: plan.params.length,
    },
  };
}

/**
 * Renders a `GROUPING SETS` rollup statement for exact deduplicated `distinctCount`
 * column totals, row totals, and grand total (Spec D6).
 *
 * Emits `_grp_mask` via ClickHouse's `grouping(...)` bitmask (standard SQL: 1 = aggregated):
 *   - grand total (`()`)
 *   - column totals (grouping over non-all colDims only, all rows aggregated)
 *   - row totals (grouping over non-all rowDims only, all cols aggregated — cross tables)
 *
 * When only the grand total is needed (no grouped colDims), emits a direct ungrouped
 * aggregate instead of `GROUP BY GROUPING SETS (())` (ClickHouse rejects `grouping(x)`
 * when `x` appears in no grouping set).
 */
export function renderDistinctRollupQuery(plan: ClickHousePlan): RenderedQuery | null {
  if (!plan.needsDistinctRollups) return null;
  const distinctMeasures = plan.baseMeasures.filter((m) => m.aggregate === "distinctCount");
  if (distinctMeasures.length === 0) return null;

  const { withClause, fromClause, tableRef } = renderFromClause(plan);
  const groupedRowDims = plan.rowDims.filter((d) => !d.isAllOnly);
  const groupedColDims = plan.colDims.filter((d) => !d.isAllOnly);
  const groupedAllDims: CompiledAxisDim[] = [...groupedRowDims, ...groupedColDims];
  const whereSql = plan.whereClauses.length > 0 ? `\nWHERE ${plan.whereClauses.join("\n  AND ")}` : "";

  const sets: string[] = ["()"];
  if (groupedColDims.length > 0) {
    sets.push(`(${groupedColDims.map((d) => quoteIdent(d.alias)).join(", ")})`);
  }
  if (groupedRowDims.length > 0 && groupedColDims.length > 0) {
    sets.push(`(${groupedRowDims.map((d) => quoteIdent(d.alias)).join(", ")})`);
  }

  let sql: string;
  if (sets.length === 1) {
    // Only grand total needed: plain ungrouped aggregate with constant `_grp_mask`.
    const grandMask = groupedAllDims.length === 0 ? 0 : (1 << groupedAllDims.length) - 1;
    const selectCols: string[] = [
      `${grandMask} AS \`_grp_mask\``,
      ...renderMeasureSelects(distinctMeasures),
    ];
    sql = `${withClause}SELECT\n  ${selectCols.join(",\n  ")}\n${fromClause}${whereSql}`;
  } else {
    const selectCols: string[] = [
      `grouping(${groupedAllDims.map((d) => quoteIdent(d.alias)).join(", ")}) AS \`_grp_mask\``,
      ...groupedAllDims.map((d) => `${d.keyExpr} AS ${quoteIdent(d.alias)}`),
      ...renderMeasureSelects(distinctMeasures),
    ];
    sql = `${withClause}SELECT\n  ${selectCols.join(",\n  ")}\n${fromClause}${whereSql}\nGROUP BY GROUPING SETS ( ${sets.join(", ")} )`;
  }

  return {
    sql,
    params: paramsMap(plan),
    debugSummary: {
      table: tableRef,
      rowDims: plan.rowDims.map((d) => d.level),
      colDims: plan.colDims.map((d) => d.level),
      measures: distinctMeasures.map((m) => m.key),
      hasUnpivot: Boolean(plan.unpivot),
      hasFinal: plan.source.mode === "replacing",
      paramCount: plan.params.length,
    },
  };
}

/**
 * Renders an S1-style member enumeration query for `showEmpty: true` (Spec 5.3.4),
 * capped at `maxMembers` (default `CUBE_LIMITS.filterMembers = 300`).
 */
export function renderShowEmptyMembersQuery(
  plan: ClickHousePlan,
  maxMembers = 300,
): RenderedQuery | null {
  const dim = plan.showEmptyDim;
  if (!dim) return null;

  const { withClause, fromClause, tableRef } = renderFromClause(plan);
  // Use baseScopeClauses (cube rowFilter + cubeScope teams) so empty members under other filters still appear.
  const whereSql = plan.baseScopeClauses.length > 0 ? `\nWHERE ${plan.baseScopeClauses.join("\n  AND ")}` : "";

  const sql =
    `${withClause}SELECT\n  ${dim.keyExpr} AS \`k\`,\n  ${dim.orderExpr} AS \`ord\`\n` +
    `${fromClause}${whereSql}\nGROUP BY \`k\`\nORDER BY \`ord\` ASC, \`k\` ASC\nLIMIT ${maxMembers}`;

  return {
    sql,
    params: paramsMap(plan),
    debugSummary: {
      table: tableRef,
      rowDims: [dim.level],
      colDims: [],
      measures: [],
      hasUnpivot: Boolean(plan.unpivot),
      hasFinal: plan.source.mode === "replacing",
      paramCount: plan.params.length,
    },
  };
}
