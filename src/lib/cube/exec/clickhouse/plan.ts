/**
 * Intermediate Representation (IR) for the ClickHouse OLAP SQL compiler
 * (Spec v2.0, Phase 1).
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
  /** Alias in the SELECT / GROUP BY result (`r0`, `r1`, `c0`, ...). */
  readonly alias: string;
  /** Alias for the canonical order tie-breaker (`ro0`, `co0`, ...). */
  readonly orderAlias: string;
  /** Result field metadata passed straight through to `GridAxes`. */
  readonly field: CubeResultField;
  /** True when a native v2 dimension is collapsed to its single `"__ALL__"` root member. */
  readonly isAllOnly?: boolean;
  /** Display label of the `"__ALL__"` root member (e.g. `"All Queue"`, `"All Priorität"`). */
  readonly allMemberLabel?: string;
  /** True when `"__ALL__"` is expanded (not hidden) so both `"All <Dim>"` and level children render. */
  readonly includeAllParent?: boolean;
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
  /** Scope + cube `rowFilter` predicates only (used by `showEmpty` member enumeration). */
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
