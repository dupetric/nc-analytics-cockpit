/**
 * In-memory `CubeExecutor` adapter behind the Grid Seam (Spec v2.0, 5.1).
 *
 * Wraps the existing columnar `CubeIndex` + `resolveAxes` + `createCellEvaluator`
 * + `createMemoryGridReader` without altering behavior (byte-identical to the
 * legacy synchronous `executeQuery` path, verified by `npm run golden:check` and
 * `npm run parity:check`).
 *
 * PURE module: no `fs`, no `next/*`, importable from client, server and scripts.
 */

import { resolveAxes } from "../axes";
import { createCellEvaluator } from "../eval-cell";
import { indexFromFacts, isCubeIndex, type CubeIndex } from "../fact-index";
import { createMemoryGridReader, shapeResult, type CubeResult } from "../postprocess";
import { CUBE_LIMITS, prepareCubeQuery, type AnyCubeQuery } from "../query";
import type { CubeDef, CubeFact } from "../schema";
import { todayBerlin } from "../time";
import {
  CubeQueryError,
  type CubeExecutor,
  type ExecutorGrid,
  type ExecutorInput,
  type ExecutorMeta,
} from "./types";

const MEMORY_CAPABILITIES = {
  showEmpty: true,
  groupingSets: true,
  topNPushdown: false,
} as const;

/**
 * Creates a `CubeExecutor` bound to an already-scoped in-memory `CubeIndex`
 * (or legacy `CubeFact[]`). Used for `sample`, `csv`, and `api` sources (<= 50k rows)
 * and as the permanent parity oracle for ClickHouse tests.
 */
export function createMemoryExecutor(data: CubeIndex | readonly CubeFact[]): CubeExecutor {
  return {
    id: "memory",
    capabilities: MEMORY_CAPABILITIES,
    async execute(input: ExecutorInput): Promise<ExecutorGrid> {
      const t0 = performance.now();
      const index = isCubeIndex(data) ? data : indexFromFacts(input.cube, data);
      const axes = resolveAxes(
        input.cube,
        index,
        input.query,
        input.calc,
        input.calcMembers,
        input.today,
      );
      const evaluator = createCellEvaluator(
        input.cube,
        index,
        input.query,
        axes,
        input.calc,
        input.calcMembers,
        input.budget.maxTupleLookups,
      );
      const reader = createMemoryGridReader(index, input.query, axes, evaluator);
      const elapsedMs = Math.round((performance.now() - t0) * 100) / 100;
      return {
        reader,
        meta: { source: "memory", elapsedMs },
      };
    },
  };
}

/**
 * Shared async pipeline for ANY `CubeExecutor` behind the Grid Seam:
 *   1. `prepareCubeQuery` (upgrade v1 -> v2, schema + limit validation, AST compile)
 *   2. `executor.execute(input)` -> bounded `ExecutorGrid` (<= maxCells)
 *   3. `shapeResult` -> final `CubeResult` (identical across all executors)
 */
export async function executeThroughSeam(
  source: CubeDef,
  q: AnyCubeQuery,
  executor: CubeExecutor,
  opts?: {
    teams?: readonly string[] | null;
    today?: string;
    maxTupleLookups?: number;
  },
): Promise<{ result: CubeResult; meta: ExecutorMeta }> {
  const prep = prepareCubeQuery(source, q);
  if (!prep.ok) {
    throw new CubeQueryError("E_QUERY_LIMIT", prep.error);
  }
  const { cube, query, calc, calcMembers } = prep.prepared;
  const input: ExecutorInput = {
    cube,
    query,
    calc,
    calcMembers,
    teams: opts?.teams ?? null,
    today: opts?.today ?? todayBerlin(),
    budget: {
      maxTupleLookups: opts?.maxTupleLookups ?? CUBE_LIMITS.v2.maxTupleLookups,
      maxCells: CUBE_LIMITS.v2.maxCells,
      maxRows: query.compat === "v1" ? CUBE_LIMITS.maxRows : CUBE_LIMITS.v2.maxRows,
    },
  };
  const grid = await executor.execute(input);
  const result = shapeResult(cube, query, grid.reader, calc);
  return { result, meta: grid.meta };
}
