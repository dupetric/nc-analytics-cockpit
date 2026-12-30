/**
 * Grid Seam (Spec v2.0, Decision D1a) — Executor & GridReader contracts.
 *
 * Separates heavy aggregation (`CubeExecutor` / `GridReader`: in-memory columnar
 * `CubeIndex` or ClickHouse HTTP SQL) from shared report shaping (`shapeResult`
 * in `../postprocess.ts`: row filters, hideEmpty, Top-N + "All others", sort,
 * limit, Add calculated columns, totals, conditional cellFormats).
 *
 * PURE module: no `fs`, no `next/*`, importable from client, server and scripts.
 */

import type { AxisTuple, CubeResultField } from "../axes";
import type { ExprNode } from "../expr";
import { MdxQueryError } from "../mdx";
import type { CompiledCalculatedMembers } from "../member-expr";
import type { CubeQueryV2 } from "../query";
import type { CubeDef } from "../schema";
import type { ShiftUnitLevel } from "../time";

/** Supported execution backends behind the Grid Seam. */
export type ExecutorId = "memory" | "clickhouse";

/**
 * Stable English error codes shared by all executors and API/MCP surfaces
 * (Spec Section 5.2). User-facing messages remain localized by context.
 */
export type CubeErrorCode =
  | "E_UNKNOWN_CUBE"
  | "E_UNKNOWN_MEASURE"
  | "E_UNKNOWN_DIMENSION"
  | "E_UNKNOWN_LEVEL"
  | "E_UNKNOWN_MEMBER"
  | "E_QUERY_LIMIT"
  | "E_CELLS_EXCEEDED"
  | "E_SQL_TIMEOUT"
  | "E_SOURCE_UNAVAILABLE"
  | "E_NOT_SUPPORTED"
  | "E_SCOPE"
  | "E_CQL_SYNTAX"
  | "E_CQL_SEMANTIC";

const ERROR_HTTP_STATUS: Record<CubeErrorCode, number> = {
  E_UNKNOWN_CUBE: 400,
  E_UNKNOWN_MEASURE: 400,
  E_UNKNOWN_DIMENSION: 400,
  E_UNKNOWN_LEVEL: 400,
  E_UNKNOWN_MEMBER: 400,
  E_QUERY_LIMIT: 400,
  E_CELLS_EXCEEDED: 400,
  E_SQL_TIMEOUT: 504,
  E_SOURCE_UNAVAILABLE: 503,
  E_NOT_SUPPORTED: 409,
  E_SCOPE: 403,
  E_CQL_SYNTAX: 400,
  E_CQL_SEMANTIC: 400,
};

/**
 * Typed cube query error extending `MdxQueryError` so existing `instanceof MdxQueryError`
 * handlers remain compatible while new API/MCP routes inspect `.code` and `.httpStatus`.
 */
export class CubeQueryError extends MdxQueryError {
  readonly code: CubeErrorCode;
  readonly httpStatus: number;

  constructor(code: CubeErrorCode, message: string) {
    super(message);
    this.name = "CubeQueryError";
    this.code = code;
    this.httpStatus = ERROR_HTTP_STATUS[code];
  }
}

export function isCubeQueryError(err: unknown): err is CubeQueryError {
  return err instanceof CubeQueryError;
}

/** Maps a `CubeErrorCode` to its canonical HTTP status (default `400`). */
export function cubeErrorHttpStatus(code?: CubeErrorCode): number {
  return code ? ERROR_HTTP_STATUS[code] : 400;
}

/** Resolved axis structure handed to `shapeResult` through `GridReader`. */
export interface GridAxes {
  readonly activeMeasures: readonly string[];
  readonly measuresAxis: "columns" | "rows" | "pages";
  readonly rowFields: CubeResultField[];
  readonly columnFields: CubeResultField[];
  readonly columnField?: CubeResultField;
  readonly rowTuples: readonly AxisTuple[];
  readonly colTuples: readonly AxisTuple[];
  readonly allRegularColTuples: readonly AxisTuple[];
  readonly hiddenColumns: number;
}

/** Column scope when evaluating a row-level measure outside a single column cell. */
export type RowMeasureScope =
  | { kind: "unbound" }
  | { kind: "allRegularCols" }
  | { kind: "visibleCols"; colTupleIndices: readonly number[] };

/** Request for evaluating the synthetic `"All others"` row (unrounded values). */
export interface OthersEvalSpec {
  readonly excludedRowIndices: readonly number[];
  /** Non-calc columns to evaluate (index aligns with `colPlan`); `null` entries are skipped. */
  readonly columns: readonly ({ colTupleIdx: number; measureKey: string } | null)[];
  /** Measures for the optional `"All others"` row-total column, or `null` when not shown. */
  readonly totalMeasures: readonly string[] | null;
}

/** Request for evaluating column totals and optional grand total (unrounded values). */
export interface TotalsEvalSpec {
  readonly isV1: boolean;
  readonly removedRegular: boolean;
  readonly keptRegularIndices: readonly number[];
  readonly excludedForOthersIndices: readonly number[];
  readonly visibleColTupleIndices: readonly number[];
  readonly hasNonMeasureColDim: boolean;
  readonly showTotalColumn: boolean;
  readonly measuresAxis: "columns" | "rows" | "pages";
  /** Column totals to evaluate; `null` entries correspond to calc columns without raw total lookup. */
  readonly colSpecs: readonly ({ colTupleIdx: number; measureKey: string } | null)[];
  /** Measures for the grand total, or `null` when not applicable. */
  readonly grandTotalMeasures: readonly string[] | null;
}

/**
 * Abstract read-only grid interface consumed by `shapeResult` (`postprocess.ts`).
 *
 * Has zero dependency on `CubeIndex`, `Uint8Array` bitmasks, or any specific database.
 * - Memory executor implements this over `CubeIndex` + `CellEvaluator` (zero-copy golden parity).
 * - ClickHouse executor (Phase 1) implements this over the ClickHouse `ExecutorGrid` + `GROUPING SETS` rollups.
 */
export interface GridReader {
  readonly axes: GridAxes;
  /** Evaluates a regular grid cell `(rowIdx, colTupleIdx, measureKey)` (unrounded). */
  evalCell(rowIdx: number, colTupleIdx: number, measureKey: string, useSeries: boolean): number | null;
  /** Evaluates a time-shifted cell (`monthAgo` / `yearAgo` Add-calculated columns). */
  evalTimeAgo(rowIdx: number, colTupleIdx: number, measureKey: string, unit: ShiftUnitLevel, offset: number): number | null;
  /** Evaluates a row-level measure (cross-table row total, sort total, or un-columned filter target). */
  evalRowMeasure(rowIdx: number, measureKey: string, scope: RowMeasureScope): number | null;
  /** Evaluates the deduplicated `"All others"` row cells and optional row totals (unrounded). */
  evalOthers(spec: OthersEvalSpec): { cells: (number | null)[]; totals: (number | null)[] | null };
  /** Evaluates deduplicated column totals and optional grand total (unrounded). */
  evalTotals(spec: TotalsEvalSpec): { colTotals: (number | null)[]; grandTotal: (number | null)[] | undefined };
}

/** Input handed to a `CubeExecutor` after upstream `prepareCubeQuery` validation. */
export interface ExecutorInput {
  readonly cube: CubeDef;
  readonly query: CubeQueryV2;
  readonly calc: ReadonlyMap<string, ExprNode>;
  readonly calcMembers: ReadonlyMap<string, CompiledCalculatedMembers>;
  /** Server-resolved `cubeScope` allowed team keys (`null` = unrestricted / admin). */
  readonly teams: readonly string[] | null;
  /** Deterministic reference ISO calendar day (`YYYY-MM-DD`). */
  readonly today: string;
  readonly budget: {
    readonly maxTupleLookups: number;
    readonly maxCells: number;
    readonly maxRows: number;
  };
}

/** Serializable execution metadata attached to executor outputs and API responses. */
export interface ExecutorMeta {
  readonly source: ExecutorId;
  readonly elapsedMs: number;
  readonly cacheHit?: boolean;
}

/**
 * Bounded aggregation grid returned by a `CubeExecutor` (Spec 5.1.1).
 * Bounded by `CUBE_LIMITS.v2.maxCells` (40,000) before reaching `shapeResult`.
 */
export interface ExecutorGrid {
  readonly reader: GridReader;
  readonly meta: ExecutorMeta;
}

/** Capability flags inspected by the router and parity harness. */
export interface ExecutorCapabilities {
  readonly showEmpty: boolean;
  readonly groupingSets: boolean;
  readonly topNPushdown: boolean;
}

/** Pluggable OLAP execution backend behind the Grid Seam (D1a). */
export interface CubeExecutor {
  readonly id: ExecutorId;
  readonly capabilities: ExecutorCapabilities;
  execute(input: ExecutorInput): Promise<ExecutorGrid>;
}
