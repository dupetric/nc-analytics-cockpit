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
import type { AuxQuerySpec, ClickHousePlan, CompiledAxisDim, CompiledBaseMeasure, RenderedQuery } from "./plan";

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
 * Renders the primary `GROUP BY` aggregation statement (Spec 5.3.3 + Phase 2 multi-level trees).
 */
export function renderMainQuery(plan: ClickHousePlan): RenderedQuery {
  const { withClause, fromClause, tableRef } = renderFromClause(plan);
  const groupedDims: CompiledAxisDim[] = [...plan.rowDims, ...plan.colDims].filter((d) => !d.isAllOnly);

  const groupSlots = groupedDims.flatMap((d) =>
    d.tree
      ? d.tree.levels.map((tl) => ({
          keyExpr: tl.keyExpr,
          orderExpr: tl.orderExpr,
          alias: tl.alias,
          orderAlias: tl.orderAlias,
        }))
      : [
          {
            keyExpr: d.keyExpr,
            orderExpr: d.orderExpr,
            alias: d.alias,
            orderAlias: d.orderAlias,
          },
        ],
  );

  const selectCols: string[] = [
    ...groupSlots.map((s) => `${s.keyExpr} AS ${quoteIdent(s.alias)}`),
    ...groupSlots.map((s) => `${s.orderExpr} AS ${quoteIdent(s.orderAlias)}`),
    ...groupedDims
      .filter((d) => Boolean(d.parentKeyExpr && d.parentAlias))
      .map((d) => `any(${d.parentKeyExpr!}) AS ${quoteIdent(d.parentAlias!)}`),
    ...renderMeasureSelects(plan.baseMeasures),
  ];

  const whereSql = plan.whereClauses.length > 0 ? `\nWHERE ${plan.whereClauses.join("\n  AND ")}` : "";
  const groupBySql =
    groupSlots.length > 0
      ? `\nGROUP BY ${groupSlots.map((s) => quoteIdent(s.alias)).join(", ")}`
      : "";
  const orderBySql =
    groupSlots.length > 0
      ? `\nORDER BY ${groupSlots.map((s) => `${quoteIdent(s.orderAlias)} ASC, ${quoteIdent(s.alias)} ASC`).join(", ")}`
      : "";
  const limitSql = groupSlots.length > 0 ? `\nLIMIT ${plan.maxGridRows}` : "";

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
 * Renders a Phase 2 bounded auxiliary ClickHouse query (`shift`, `parent`, `tuple`, `calculatedMembers`).
 * Shares the exact same `FROM` / `ARRAY JOIN` / `{pN:Type}` parameterization as `renderMainQuery`.
 */
export function renderAuxQuery(plan: ClickHousePlan, aux: AuxQuerySpec): RenderedQuery {
  const { withClause, fromClause, tableRef } = renderFromClause(plan);
  const groupedDims: CompiledAxisDim[] = [...aux.rowDims, ...aux.colDims].filter((d) => !d.isAllOnly);

  const selectCols: string[] = [
    ...groupedDims.map((d) => `${d.keyExpr} AS ${quoteIdent(d.alias)}`),
    ...renderMeasureSelects(aux.baseMeasures),
  ];

  const whereSql = aux.whereClauses.length > 0 ? `\nWHERE ${aux.whereClauses.join("\n  AND ")}` : "";
  const groupBySql =
    groupedDims.length > 0
      ? `\nGROUP BY ${groupedDims.map((d) => quoteIdent(d.alias)).join(", ")}`
      : "";
  const limitSql = groupedDims.length > 0 ? `\nLIMIT ${aux.maxRows}` : "";

  const sql = `${withClause}SELECT\n  ${selectCols.join(",\n  ")}\n${fromClause}${whereSql}${groupBySql}${limitSql}`;

  return {
    sql,
    params: paramsMap(plan),
    debugSummary: {
      table: tableRef,
      rowDims: aux.rowDims.map((d) => d.level),
      colDims: aux.colDims.map((d) => d.level),
      measures: aux.baseMeasures.map((m) => m.key),
      hasUnpivot: Boolean(plan.unpivot),
      hasFinal: plan.source.mode === "replacing",
      paramCount: plan.params.length,
    },
  };
}

/**
 * Renders a `GROUPING SETS` rollup statement for exact deduplicated `distinctCount`
 * column totals, row totals, and grand total (Spec D6).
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
