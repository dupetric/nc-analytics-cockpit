/**
 * Intermediate Representation (IR) for the ClickHouse OLAP SQL compiler
 * (Spec v2.0, Phase 1 + Phase 2: long-range time shifts, tuple/parent/series
 * context functions, and aggregate/formula calculated dimension members).
 *
 * Strictly separates pure query planning (`compile.ts`) from SQL text rendering
 * (`render.ts`) and HTTP execution (`execute.ts`), making plans unit-testable
 * and fuzz-testable without a running database.
 *
 * PURE module: no `fs`, no `next/*`, importable from client, server and scripts.
 */

import type { CubeResultField } from "../../axes";
import type { CubeAggregate } from "../../schema";
import type { StoredClickHouseSource } from "../source-schema";

/** Parameterized value bound via ClickHouse `{pN:Type}` syntax — never interpolated. */
export type ParamType = "String" | "Float64" | "Int64" | "Array(String)";

export interface BoundParam {
  readonly name: string;
  readonly type: ParamType;
  readonly value: string | number | readonly string[];
}

/** One hierarchy level compiled into ClickHouse SQL for multi-level tree expansion. */
export interface CompiledTreeLevel {
  readonly level: string;
  readonly keyExpr: string;
  readonly orderExpr: string;
  readonly alias: string;
  readonly orderAlias: string;
  readonly fixedMembers?: readonly string[];
  readonly memberLabels: Readonly<Record<string, string>>;
}

/**
 * Multi-level hierarchy expansion spec (`spec.expanded` / `spec.expandAll` / `spec.hiddenParents`)
 * compiled for ClickHouse so mixed-depth trees (e.g. `All Time -> 2025, 2026 -> Q1 2026 -> Jan 2026`)
 * render with 100% parity against the in-memory `axes.ts` hierarchy walker.
 */
export interface CompiledTreeSpec {
  /** Hierarchy levels compiled from coarsest (`depth = 1`) down to `maxDepth`. */
  readonly levels: readonly CompiledTreeLevel[];
  /** Starting root depth (`0` = `__ALL__`, `1` = `levels[0]`, etc.). */
  readonly startDepth: number;
  /** Total number of levels in the dimension's full hierarchy (for `expandable` flags). */
  readonly totalLevels: number;
  readonly expandedPaths: readonly string[];
  readonly hiddenParents: readonly string[];
  readonly expandAll: boolean;
  readonly allMemberLabel: string;
  /** Optional explicit member roots when `mode: "members"` selects specific nodes without `{ t: "all" }`. */
  readonly selectedRoots?: readonly { readonly level?: string; readonly key: string }[];
  /** Optional exact ClickHouse aux query IDs per ancestor depth (`0..levels.length-1`) for `distinctCount` measures. */
  readonly distinctAuxByDepth?: Record<number, string>;
}

/** One resolved axis dimension placed on rows or columns. */
export interface CompiledAxisDim {
  /** Logical dimension key (e.g. `"Queue"`, `"Time"`). */
  readonly dim: string;
  /** Resolved concrete level key (e.g. `"Queue"`, `"Monat"`, `"IsoWoche"`). */
  readonly level: string;
  /** Hierarchy key (e.g. `"default"`, `"weekly"`). */
  readonly hierarchy: string;
  /** ClickHouse SQL expression evaluating to the canonical member key (`String`). */
  readonly keyExpr: string;
  /** ClickHouse SQL expression used to sort members in canonical order. */
  readonly orderExpr: string;
  /** Whether this is a time dimension level. */
  readonly isTime: boolean;
  /** Schema-fixed member order (from `d.members`), if declared. */
  readonly fixedMembers?: readonly string[];
  /** Schema/query member label map (`key -> display label`). */
  readonly memberLabels: Readonly<Record<string, string>>;
  /** Alias in the SELECT / GROUP BY result (`r_0`, `r_1`, `c_0`, ...). */
  readonly alias: string;
  /** Alias for the canonical order tie-breaker (`ro_0`, `co_0`, ...). */
  readonly orderAlias: string;
  /** Result field metadata passed straight through to `GridAxes`. */
  readonly field: CubeResultField;
  /** True when a native v2 dimension is collapsed to its single `"__ALL__"` root member. */
  readonly isAllOnly?: boolean;
  /** Display label of the `"__ALL__"` root member (e.g. `"All Queue"`, `"All Priorität"`). */
  readonly allMemberLabel?: string;
  /** True when `"__ALL__"` is expanded (not hidden) so both `"All <Dim>"` and level children render. */
  readonly includeAllParent?: boolean;
  /** True in native v2 when this level has finer child levels in its hierarchy (so UI shows `+`). */
  readonly isExpandableLevel?: boolean;
  /** Depth in the active hierarchy (`0` = `__ALL__` or v1 flat, `1..K` = hierarchy level depth). */
  readonly levelDepth?: number;
  /** Present when this dimension uses multi-level hierarchy expansion (`expanded` / `expandAll`). */
  readonly tree?: CompiledTreeSpec;
  /**
   * Optional parent level key for non-Time multi-level hierarchies (so `parent(expr, Dim)`
   * can resolve each child member's parent key directly from `mainRows`).
   */
  readonly parentLevel?: string;
  readonly parentKeyExpr?: string;
  readonly parentAlias?: string;
}

/** One base (non-calculated) measure compiled to ClickHouse aggregate SQL. */
export interface CompiledBaseMeasure {
  readonly key: string;
  readonly aggregate: CubeAggregate;
  /** Primary aggregate SQL expression (`m_0`, `m_1`, ...). */
  readonly aggExpr: string;
  /** Result alias for the primary value. */
  readonly alias: string;
  /**
   * For `avg` measures, we also fetch `(sum, count)` pairs so `GridReader` can
   * compute exact weighted averages for row totals, column totals, grand total,
   * and `"All others"` without an extra SQL query.
   */
  readonly sumExpr?: string;
  readonly sumAlias?: string;
  readonly countExpr?: string;
  readonly countAlias?: string;
}

/** Event unpivoting spec when a cube has one or more `role: "date"` columns. */
export interface EventUnpivotSpec {
  readonly dateColumns: readonly {
    readonly column: string;
    readonly parseExpr: string;
  }[];
}

/**
 * Auxiliary bounded ClickHouse aggregation query compiled statically for Phase 2
 * context functions (`shift`, `parent`, `tuple`) and `calculatedMembers`.
 *
 * Security invariant: `whereClauses` ALWAYS includes `plan.baseScopeClauses`
 * (`def.rowFilter` + mandatory `cubeScope` team filter) and uses `{pN:Type}` params only.
 */
export interface AuxQuerySpec {
  /** Deterministic lookup identifier shared between `compile.ts` and `grid-reader.ts`. */
  readonly id: string;
  readonly kind: "shift" | "context" | "cm_agg" | "cm_ref";
  /** Row dimensions kept in `GROUP BY` for this auxiliary query (aligned by `dim` name). */
  readonly rowDims: readonly CompiledAxisDim[];
  /** Column dimensions kept in `GROUP BY` for this auxiliary query (aligned by `dim` name). */
  readonly colDims: readonly CompiledAxisDim[];
  /** Full WHERE clauses (ALWAYS starts with immutable `baseScopeClauses`). */
  readonly whereClauses: readonly string[];
  readonly baseMeasures: readonly CompiledBaseMeasure[];
  readonly maxRows: number;
}

/** One compiled calculated dimension member placed on rows or columns. */
export interface CompiledCalcMemberAxisItem {
  readonly axis: "rows" | "columns";
  /** Index into `plan.rowDims` or `plan.colDims`. */
  readonly dimIdx: number;
  readonly dim: string;
  readonly hierarchy: string;
  readonly level: string;
  readonly key: string;
  readonly label: string;
  readonly kind: "calc_agg" | "calc_formula";
  /** For `calc_agg`: ID of the auxiliary ClickHouse query containing exact aggregated rows for this member. */
  readonly aggAuxId?: string;
  readonly calcDecimals?: number;
  readonly calcUnit?: string;
}

/** Formula calculated member placed on the page filter axis. */
export interface PageFormulaSpec {
  readonly dim: string;
  readonly hierarchy: string;
  readonly level: string;
  readonly key: string;
}

/** Complete compiled ClickHouse plan for a `CubeQueryV2`. */
export interface ClickHousePlan {
  readonly cubeId: string;
  readonly source: Pick<StoredClickHouseSource, "id" | "database" | "table" | "mode">;
  readonly measuresAxis: "columns" | "rows" | "pages";
  readonly activeMeasures: readonly string[];
  readonly rowDims: readonly CompiledAxisDim[];
  readonly colDims: readonly CompiledAxisDim[];
  readonly rowFields: CubeResultField[];
  readonly columnFields: CubeResultField[];
  readonly columnField?: CubeResultField;
  readonly baseMeasures: readonly CompiledBaseMeasure[];
  readonly unpivot: EventUnpivotSpec | null;
  /** Base WHERE predicates (cube `rowFilter`, `cubeScope` teams, page/dim filters, `timeFilter`). */
  readonly whereClauses: readonly string[];
  /** Scope + cube `rowFilter` predicates only (IMMUTABLE — never removed by any context override). */
  readonly baseScopeClauses: readonly string[];
  /** All bound `{pN:Type}` parameters referenced across expressions and predicates. */
  readonly params: readonly BoundParam[];
  /** Hard row cap (`maxCells + 1`) so an oversized grid aborts with `E_CELLS_EXCEEDED`. */
  readonly maxGridRows: number;
  /** True when any required base measure uses `distinctCount` (triggers exact rollup totals). */
  readonly hasDistinctCount: boolean;
  /** Optional `showEmpty` single-row-dim member enumeration query. */
  readonly showEmptyDim?: CompiledAxisDim;
  /** Whether query uses `query.totals` requiring exact `distinctCount` rollup totals. */
  readonly needsDistinctRollups: boolean;
  /** Phase 2: Parallel auxiliary queries for `shift`, `parent`, `tuple`, and `calculatedMembers`. */
  readonly auxQueries: readonly AuxQuerySpec[];
  /** Phase 2: AuxQuery ID for shifted time lookups when `mainQuery` has a Time filter. */
  readonly shiftAuxId?: string;
  /** Phase 2: Calculated dimension members rendered on rows/columns. */
  readonly calcMemberAxisItems: readonly CompiledCalcMemberAxisItem[];
  /** Phase 2: Formula calculated dimension members placed on page filters. */
  readonly pageFormulas: readonly PageFormulaSpec[];
}

/** Rendered SQL statement + bound parameter map ready for `@clickhouse/client`. */
export interface RenderedQuery {
  readonly sql: string;
  readonly params: Record<string, string | number | readonly string[]>;
  /** Safe diagnostic summary (identifiers/shape only — NEVER parameter values). */
  readonly debugSummary: {
    readonly table: string;
    readonly rowDims: readonly string[];
    readonly colDims: readonly string[];
    readonly measures: readonly string[];
    readonly hasUnpivot: boolean;
    readonly hasFinal: boolean;
    readonly paramCount: number;
  };
}

/** Canonical deterministic key for a context-override auxiliary query (shared by `compile.ts` & `grid-reader.ts`). */
export type ContextOverrideKeyPart =
  | { dim: string; kind: "all" }
  | { dim: string; kind: "member"; level?: string; member: string }
  | { dim: string; kind: "parentLevel"; level: string };

export function buildContextAuxId(
  overrides: readonly ContextOverrideKeyPart[],
  shiftedTime: boolean,
): string {
  const parts = [...overrides]
    .sort((a, b) => a.dim.localeCompare(b.dim))
    .map((o) => {
      if (o.kind === "all") return `${o.dim}=*`;
      if (o.kind === "parentLevel") return `${o.dim}=^${o.level}`;
      return `${o.dim}=${o.level ? `${o.level}:` : ""}${o.member}`;
    });
  return `ctx:${shiftedTime ? "S|" : ""}${parts.join("&")}`;
}
