/**
 * Modular v2 OLAP Cube Engine — slim orchestrator (~120 lines).
 *
 * ONE single execution path for all structured queries (v1 via `upgradeQuery`,
 * native v2, and legacy MDX via `fromMdx`), operating on the columnar `CubeIndex`:
 *
 *   1. Prepare (`prepareCubeQuery` -> `upgradeQuery` + schema/limit check + AST compile)
 *   2. Columnar `CubeIndex` (passed directly from LRU cache, or bridged via cached `indexFromFacts`)
 *   3. Stage 3 & 4 (`axes.ts`): Page masks, `timeFilter`, axis resolution, N-dim cross-join, Nonempty
 *   4. Stage 5 (`eval-cell.ts`): Single-pass bulk aggregation + memoized inverted-index evaluator
 *   5. Stage 5b–8 (`postprocess.ts`): Row filters, Hide empty, Top/Bottom N (+ All others), Order,
 *      Limit, Add calculated, deduplicated Totals (formula re-eval), conditional cellFormats
 *
 * Complexity: O(N_masked * (P + M_base) + |R| * |C| + |R| log |R| + T * min_bucket)
 * where T <= `CUBE_LIMITS.v2.maxTupleLookups` (50,000) and |R| * |C| <= 40,000.
 *
 * PURE module: no `fs`, no `next/*`, importable from client, server and scripts.
 */

import {
  cascadingPageMembers as computeCascadingPageMembers,
  resolveAxes,
  type CascadingPageOption,
} from "./axes";
import { createCellEvaluator } from "./eval-cell";
import { indexFromFacts, isCubeIndex, type CubeIndex } from "./fact-index";
import { MdxQueryError } from "./mdx";
import {
  postprocessResult,
  type CellFormatStyle,
  type CubeResult,
  type CubeResultColumn,
  type CubeResultField,
  type CubeResultRow,
} from "./postprocess";
import { CUBE_LIMITS, prepareCubeQuery, type AnyCubeQuery } from "./query";
import { NONE_MEMBER_KEY, type CubeDef, type CubeFact } from "./schema";
import { todayBerlin } from "./time";

export type {
  CascadingPageOption,
  CellFormatStyle,
  CubeResult,
  CubeResultColumn,
  CubeResultField,
  CubeResultRow,
};

export interface ExecuteQueryOptions {
  /** Reference ISO calendar day `"YYYY-MM-DD"` for relative time presets & `timeFilter` (default: today in Europe/Berlin). */
  today?: string;
  /** Override for the on-demand tuple/shift lookup budget (default: `CUBE_LIMITS.v2.maxTupleLookups`). */
  maxTupleLookups?: number;
}

/**
 * Runs a structured v1 or v2 cube query through the unified v2 pipeline.
 * Throws `MdxQueryError` (German message) when the query does not fit the cube
 * or exceeds runtime cell/lookup limits.
 */
export function executeQuery(
  source: CubeDef,
  data: CubeIndex | readonly CubeFact[],
  q: AnyCubeQuery,
  opts?: ExecuteQueryOptions,
): CubeResult {
  // Stage 1: upgrade (if v1) + schema/limit validation + AST compilation
  const prep = prepareCubeQuery(source, q);
  if (!prep.ok) throw new MdxQueryError(prep.error);
  const { cube, query, calc, calcMembers } = prep.prepared;

  // Stage 2: columnar CubeIndex (build/cache on `source` so extended-cube queries reuse the cached index)
  const index = isCubeIndex(data) ? data : indexFromFacts(source, data);
  const today = opts?.today ?? todayBerlin();

  // Stages 3 & 4: page masks, timeFilter, axis resolution, N-dim cross-join, Nonempty
  const axes = resolveAxes(cube, index, query, calc, calcMembers, today);

  // Stage 5: single-pass bulk aggregation + memoized inverted-index evaluator
  const evaluator = createCellEvaluator(
    cube,
    index,
    query,
    axes,
    calc,
    calcMembers,
    opts?.maxTupleLookups ?? CUBE_LIMITS.v2.maxTupleLookups,
  );

  // Stages 5b–8: row filters, hideEmpty, Top N (+ All others), sort, limit, calcs, totals, cellFormats
  return postprocessResult(cube, index, query, axes, evaluator, calc);
}

/**
 * Computes cascading `Nonempty` page-filter options left-to-right for `q.pages`.
 * Complexity: O(P * N) where P <= 8.
 */
export function cascadingPageMembers(
  source: CubeDef,
  data: CubeIndex | readonly CubeFact[],
  q: AnyCubeQuery,
  opts?: ExecuteQueryOptions,
): Record<string, CascadingPageOption> {
  const prep = prepareCubeQuery(source, q);
  if (!prep.ok) throw new MdxQueryError(prep.error);
  const { cube, query, calc, calcMembers } = prep.prepared;
  const index = isCubeIndex(data) ? data : indexFromFacts(source, data);
  const today = opts?.today ?? todayBerlin();
  return computeCascadingPageMembers(cube, index, query, calc, calcMembers, today);
}

/**
 * Members of every dimension that occur in the data (for filter pickers and scripts).
 * Complexity: O(D * K) over pre-encoded `LevelColumn` dictionaries (plus O(N * D) once if bridging `CubeFact[]`).
 */
export function dimensionMembers(
  cube: CubeDef,
  data: CubeIndex | readonly CubeFact[],
): Record<string, { key: string; label: string }[]> {
  const index = isCubeIndex(data) ? data : indexFromFacts(cube, data);
  const out: Record<string, { key: string; label: string }[]> = {};
  for (const d of cube.dimensions) {
    const col = index.levels.get(d.key);
    if (!col) {
      out[d.key] = [];
      continue;
    }
    const items: { key: string; label: string }[] = [];
    for (let id = 0; id < col.keys.length && items.length < CUBE_LIMITS.filterMembers; id++) {
      if (id === col.noneId) continue;
      const k = col.keys[id];
      if (k === undefined || k === NONE_MEMBER_KEY) continue;
      items.push({ key: k, label: d.memberLabels?.[k] ?? col.labels[id] ?? k });
    }
    out[d.key] = items;
  }
  return out;
}
