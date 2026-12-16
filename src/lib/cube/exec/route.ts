/**
 * Executor routing behind the Grid Seam (Spec v2.0, 5.1.3).
 *
 * Routes each source kind to its target execution engine:
 *   - `sample` | `csv` | `api` -> `"memory"` (unchanged <= 50k in-memory path)
 *   - `clickhouse`             -> `"clickhouse"` (Phase 1 columnar SQL executor)
 *
 * Optional per-cube `override` enables the parity harness (`parity:check`) to
 * compare two executors over identical datasets without changing production code.
 *
 * PURE module: no `fs`, no `next/*`, importable from client, server and scripts.
 */

import { CubeQueryError, type CubeExecutor, type ExecutorId } from "./types";

export type RouteSourceKind = "sample" | "csv" | "api" | "clickhouse";

export interface RouteDecision {
  readonly executorId: ExecutorId;
  readonly reason: "override" | "source_kind";
}

/** Pure routing rule (Spec 5.1.3). */
export function chooseExecutorId(
  sourceKind: RouteSourceKind,
  override?: ExecutorId,
): RouteDecision {
  if (override) {
    return { executorId: override, reason: "override" };
  }
  if (sourceKind === "clickhouse") {
    return { executorId: "clickhouse", reason: "source_kind" };
  }
  return { executorId: "memory", reason: "source_kind" };
}

export interface ResolveExecutorOptions {
  readonly cubeId: string;
  readonly sourceKind: RouteSourceKind;
  readonly override?: ExecutorId;
  readonly registry: Partial<Record<ExecutorId, CubeExecutor>>;
  /** Emit structured `event: "cube.exec.route"` JSON log line (default: false in tests/scripts). */
  readonly log?: boolean;
}

/**
 * Resolves a concrete `CubeExecutor` from `registry` using `chooseExecutorId`.
 * Fails loudly with `CubeQueryError("E_NOT_SUPPORTED", ...)` if the chosen
 * backend is not registered (e.g. `clickhouse` before Phase 1 is enabled).
 */
export function resolveExecutor(opts: ResolveExecutorOptions): {
  executor: CubeExecutor;
  decision: RouteDecision;
} {
  const decision = chooseExecutorId(opts.sourceKind, opts.override);
  if (opts.log) {
    console.info(
      JSON.stringify({
        event: "cube.exec.route",
        cubeId: opts.cubeId,
        sourceKind: opts.sourceKind,
        executor: decision.executorId,
        reason: decision.reason,
      }),
    );
  }
  const executor = opts.registry[decision.executorId];
  if (!executor) {
    throw new CubeQueryError(
      "E_NOT_SUPPORTED",
      `Die Ausführungs-Engine „${decision.executorId}“ ist für Cube „${opts.cubeId}“ noch nicht aktiv.`,
    );
  }
  return { executor, decision };
}
