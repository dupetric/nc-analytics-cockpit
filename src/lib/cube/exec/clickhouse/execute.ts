/**
 * ClickHouse `CubeExecutor` implementation behind the Grid Seam (Spec v2.0, Phase 1 + Phase 2).
 *
 * Compiles `CubeQueryV2` -> parameterized ClickHouse SQL (main + optional distinct rollups,
 * showEmpty members, and Phase 2 parallel auxiliary queries for `shift`/`parent`/`tuple` and
 * `calculatedMembers`), executes read-only (`readonly = 1`, `max_execution_time`,
 * `max_memory_usage`), enforces `maxCells`, logs structured `event: "cube.clickhouse.execute"`
 * telemetry (identifiers & timings only — never parameter values), and wraps results in
 * `createClickHouseGridReader`.
 */

import type { ClickHouseRunner } from "../../../db/clickhouse";
import type { CubeDefinition } from "../../definition";
import { CUBE_LIMITS } from "../../query";
import type { StoredClickHouseSource } from "../source-schema";
import {
  CubeQueryError,
  type CubeExecutor,
  type ExecutorGrid,
  type ExecutorInput,
} from "../types";
import { compileClickHousePlan, type TypedColumnsMap } from "./compile";
import { createClickHouseGridReader, type ClickHouseRow } from "./grid-reader";
import {
  renderAuxQuery,
  renderDistinctRollupQuery,
  renderMainQuery,
  renderShowEmptyMembersQuery,
} from "./render";

export interface ClickHouseExecutorOptions {
  /** Per-query execution timeout override in ms. */
  timeoutMs?: number;
  /** Enable ClickHouse built-in query cache (default: false; useful for dashboards). */
  useQueryCache?: boolean;
  /** Emit structured `event: "cube.clickhouse.execute"` JSON logs (default: true). */
  log?: boolean;
}

const CLICKHOUSE_CAPABILITIES = {
  showEmpty: true,
  groupingSets: true,
  topNPushdown: false,
} as const;

export function createClickHouseExecutor(
  def: CubeDefinition,
  source: Pick<StoredClickHouseSource, "id" | "database" | "table" | "mode"> & {
    typedColumns?: TypedColumnsMap;
  },
  runner: ClickHouseRunner,
  opts?: ClickHouseExecutorOptions,
): CubeExecutor {
  return {
    id: "clickhouse",
    capabilities: CLICKHOUSE_CAPABILITIES,
    async execute(input: ExecutorInput): Promise<ExecutorGrid> {
      const t0 = performance.now();
      const plan = compileClickHousePlan(def, source, input);

      const mainQuery = renderMainQuery(plan);
      const distinctQuery = renderDistinctRollupQuery(plan);
      const showEmptyQuery = renderShowEmptyMembersQuery(plan, CUBE_LIMITS.filterMembers);
      const auxRendered = plan.auxQueries.map((aux) => ({
        id: aux.id,
        maxRows: aux.maxRows,
        rendered: renderAuxQuery(plan, aux),
      }));

      const queryOpts = {
        ...(opts?.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
        ...(opts?.useQueryCache ? { useQueryCache: true } : {}),
      };

      const [mainRows, distinctRows, showEmptyRows, ...auxRowLists] = await Promise.all([
        runner.queryRows<ClickHouseRow>(mainQuery.sql, mainQuery.params, queryOpts),
        distinctQuery
          ? runner.queryRows<ClickHouseRow>(distinctQuery.sql, distinctQuery.params, queryOpts)
          : Promise.resolve<ClickHouseRow[]>([]),
        showEmptyQuery
          ? runner.queryRows<ClickHouseRow>(showEmptyQuery.sql, showEmptyQuery.params, queryOpts)
          : Promise.resolve<ClickHouseRow[]>([]),
        ...auxRendered.map((a) => runner.queryRows<ClickHouseRow>(a.rendered.sql, a.rendered.params, queryOpts)),
      ]);

      if (mainRows.length >= plan.maxGridRows) {
        throw new CubeQueryError(
          "E_CELLS_EXCEEDED",
          `Die Abfrage überschreitet das Limit von ${input.budget.maxCells.toLocaleString("de-DE")} Zellen. Bitte Filter setzen oder gröbere Dimensionen wählen.`,
        );
      }

      const auxResults = new Map<string, readonly ClickHouseRow[]>();
      for (let i = 0; i < auxRendered.length; i++) {
        const entry = auxRendered[i]!;
        const rows = auxRowLists[i] ?? [];
        if (rows.length >= entry.maxRows) {
          throw new CubeQueryError(
            "E_CELLS_EXCEEDED",
            `Eine Kontext-Berechnung (shift/tuple/parent) überschreitet das Limit von ${input.budget.maxCells.toLocaleString("de-DE")} Zellen. Bitte Filter setzen oder gröbere Dimensionen wählen.`,
          );
        }
        auxResults.set(entry.id, rows);
      }

      const reader = createClickHouseGridReader(
        plan,
        input.cube,
        input.query,
        input.calc,
        mainRows,
        distinctRows,
        showEmptyRows,
        auxResults,
        input.calcMembers,
      );

      const elapsedMs = Math.round((performance.now() - t0) * 100) / 100;

      if (opts?.log !== false) {
        console.info(
          JSON.stringify({
            event: "cube.clickhouse.execute",
            cubeId: plan.cubeId,
            table: mainQuery.debugSummary.table,
            rowDims: mainQuery.debugSummary.rowDims,
            colDims: mainQuery.debugSummary.colDims,
            measures: mainQuery.debugSummary.measures,
            hasUnpivot: mainQuery.debugSummary.hasUnpivot,
            hasFinal: mainQuery.debugSummary.hasFinal,
            distinctRollup: Boolean(distinctQuery),
            auxQueries: auxRendered.length,
            rowsReturned: mainRows.length,
            elapsedMs,
          }),
        );
      }

      return {
        reader,
        meta: {
          source: "clickhouse",
          elapsedMs,
          ...(opts?.useQueryCache ? { cacheHit: false } : {}),
        },
      };
    },
  };
}
