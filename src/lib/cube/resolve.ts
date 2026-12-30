import "server-only";
import { getClickHouseRunner, isClickHouseConfigured } from "@/lib/db/clickhouse";
import { canSeePerPersonIn } from "@/lib/roles";
import type { User } from "@/lib/session";
import { buildLogicalDimensionMembers } from "./api";
import { ensureClickHouseSilverTable, ensureClickHouseSource, type ClickHouseTarget } from "./clickhouse-store";
import { getCube } from "./cubes";
import { SAMPLE_SOURCE, SAMPLE_TODAY } from "./dataset";
import { TIME_PARTS, timeHierarchies } from "./definition";
import { ensureCubes, loadDefinition, loadSourceTable, type StoredDefinition } from "./definition-store";
import { drillThroughRows, type DrillThroughCell, type DrillThroughResult } from "./drillthrough";
import { cascadingPageMembers, dimensionMembers, type CascadingPageOption } from "./engine";
import { executeThroughSeam, isCubeQueryError, resolveExecutor, type CubeErrorCode, type ExecutorMeta } from "./exec";
import {
  createClickHouseExecutor,
  executeClickHouseDrillThrough,
  loadClickHouseMembers,
} from "./exec/clickhouse";
import { queryCubeProps } from "./guard";
import { loadCubeIndex, type CubeIndexResult } from "./live-facts";
import { MdxQueryError, parseMdx } from "./mdx";
import { cubeQueryError, fromMdx, pageFilterLine, parseQuerySpec, resultKey, type AnyCubeQuery } from "./query";
import { knownCubeList, runMdxOnFacts, runStructuredQuery, type CubeRun } from "./run";
import { RELATIVE_TIME_PRESETS, todayBerlin } from "./time";
import { resolveReportSql } from "@/lib/sql/execute";

/**
 * Server-side execution of cube queries with the VIEWER's rights.
 *
 * Every query – report builder, report view, API – goes through here. A report
 * has no team of its own data-wise: which teams it shows is part of the query (a
 * filter on the "Team" dimension, set by the author). The server only enforces
 * what the viewer may see at all:
 *
 * - cubes without per-person data: all rows
 * - per-person cubes: only the rows of teams in which the viewer has the
 *   per-person right (team lead, management); admins see all; everyone else none
 *
 * Only the result grid reaches the browser.
 */

export type CubeAnswer = CubeRun & {
  source?: CubeIndexResult["source"];
  sourceLabel?: string;
  asOf?: string;
  /** Execution telemetry metadata (present on Grid Seam executors like ClickHouse). */
  meta?: ExecutorMeta;
  /** Stable English error code when `ok === false` and a typed `CubeQueryError` occurred. */
  errorCode?: CubeErrorCode;
  /**
   * The page-filter selection of a structured query as text ("Team: Team Basic ·
   * Queue: alle"), with the labels of the cube. Computed here so that the report
   * view does not need the cube registry in the browser.
   */
  pageLine?: string;
};

type Viewer = Pick<User, "role" | "teams" | "memberships"> & { sub?: string };

/** The teams whose rows the viewer may see in this cube (null = all), or why not. */
export function cubeScope(user: Viewer, cubeId: string): { teams: string[] | null } | { error: string } {
  const cube = getCube(cubeId);
  if (!cube) return { error: `Unbekannter Cube „[${cubeId}]“. Bekannte Cubes: ${knownCubeList()}.` };
  if (!cube.perPerson || user.role === "admin") return { teams: null };
  const teams = user.teams.filter((t) => canSeePerPersonIn(user, [t]));
  if (teams.length === 0) {
    return { error: "Diese Auswertung enthält Daten einzelner Personen und ist nur für Teamleads und Leitung sichtbar." };
  }
  return { teams };
}

function failed(err: unknown, cubeId: string): CubeAnswer {
  console.error(JSON.stringify({ event: "cube_facts_failed", cube: cubeId, error: String(err) }));
  return {
    ok: false,
    error: "Die Daten sind gerade nicht erreichbar. Bitte später erneut versuchen.",
    errorCode: "E_SOURCE_UNAVAILABLE",
  };
}

/**
 * Ensures the backing ClickHouse Bronze & typed Silver tables exist for any cube source
 * (`sample`, `csv`, `api`, or native `clickhouse`).
 * - `target` points to the typed, partitioned, indexed Silver table (`silver_<cubeId>`) for OLAP.
 * - `bronzeTarget` points to the untouched raw Bronze table (`src_<sourceId>`) for Drill-Through.
 */
async function resolveClickHouseTarget(def: StoredDefinition): Promise<{
  target: ClickHouseTarget;
  bronzeTarget: ClickHouseTarget;
  sourceKind: CubeIndexResult["source"];
  sourceLabel: string;
  asOf: string;
  isSample: boolean;
} | null> {
  const table = await loadSourceTable(def.source);
  if (!table) return null;
  const stamp = `${table.info.asOf}|${table.info.rowCount}`;
  const bronzeTarget = await ensureClickHouseSource({
    sourceId: table.info.id,
    columns: table.info.columns,
    rowCount: table.info.rowCount,
    stamp,
    explicitTarget: table.info.clickhouse,
    loadRows: () => table.rows,
  });
  const target = await ensureClickHouseSilverTable({
    def,
    bronzeTarget,
    sourceColumns: table.info.columns,
    bronzeStamp: stamp,
    isExternalClickHouse: table.info.kind === "clickhouse",
  });
  return {
    target,
    bronzeTarget,
    sourceKind: table.info.kind,
    sourceLabel: table.info.label,
    asOf: table.info.asOf,
    isSample: table.info.id === SAMPLE_SOURCE.id,
  };
}

/** Runs one structured query (v1 or v2) for the viewer (ClickHouse when configured, else in-memory `CubeIndex`). */
export async function runCubeForViewer(user: Viewer, cubeId: string, query: AnyCubeQuery): Promise<CubeAnswer> {
  await ensureCubes();
  const scope = cubeScope(user, cubeId);
  if ("error" in scope) return { ok: false, error: scope.error, errorCode: "E_SCOPE" };
  try {
    const def = await loadDefinition(cubeId);
    const cube = getCube(cubeId);

    if (def && cube && isClickHouseConfigured()) {
      const ch = await resolveClickHouseTarget(def);
      if (ch) {
        const chExec = createClickHouseExecutor(def, ch.target, getClickHouseRunner(), {
          useQueryCache: true,
        });
        const { executor } = resolveExecutor({
          cubeId,
          sourceKind: "clickhouse",
          registry: { clickhouse: chExec },
          log: true,
        });
        const today = ch.isSample ? SAMPLE_TODAY : todayBerlin();
        const { result, meta } = await executeThroughSeam(cube, query, executor, {
          teams: scope.teams,
          today,
        });
        const pageLine = pageFilterLine(cube, query);
        return {
          ok: true,
          result,
          meta,
          source: "clickhouse",
          sourceLabel: ch.sourceLabel,
          asOf: ch.asOf,
          ...(pageLine ? { pageLine } : {}),
        };
      }
    }

    const data = await loadCubeIndex(cubeId, scope.teams);
    const today = data.source === "sample" ? SAMPLE_TODAY : todayBerlin();
    const run = runStructuredQuery(cubeId, query, data.index, { today });
    const pageLine = run.ok && cube ? pageFilterLine(cube, query) : undefined;
    return { ...run, source: data.source, sourceLabel: data.sourceLabel, asOf: data.asOf, ...(pageLine ? { pageLine } : {}) };
  } catch (err) {
    if (isCubeQueryError(err)) {
      console.warn(JSON.stringify({ event: "cube.query.error", cubeId, code: err.code }));
      return { ok: false, error: err.message, errorCode: err.code };
    }
    return failed(err, cubeId);
  }
}

/** Runs an MDX-subset query (old reports, API) for the viewer (ClickHouse when configured, else in-memory). */
export async function runMdxForViewer(user: Viewer, cubeId: string, query: string): Promise<CubeAnswer> {
  await ensureCubes();
  const scope = cubeScope(user, cubeId);
  if ("error" in scope) return { ok: false, error: scope.error, errorCode: "E_SCOPE" };
  try {
    if (isClickHouseConfigured()) {
      let structured: AnyCubeQuery;
      try {
        structured = fromMdx(parseMdx(query));
      } catch (e) {
        return { ok: false, error: e instanceof MdxQueryError ? e.message : String(e) };
      }
      return await runCubeForViewer(user, cubeId, structured);
    }
    const data = await loadCubeIndex(cubeId, scope.teams);
    const today = data.source === "sample" ? SAMPLE_TODAY : todayBerlin();
    return { ...runMdxOnFacts(cubeId, query, data.index, { today }), source: data.source, sourceLabel: data.sourceLabel, asOf: data.asOf };
  } catch (err) {
    return failed(err, cubeId);
  }
}

/**
 * Members of all dimensions of a cube for the viewer (filter pickers of the
 * builder), plus:
 *   - v1 `hierarchies` (Jahr / Monat / Zeit / Tag trees) and `properties`,
 *   - v2 `logicalDimensions` (hierarchies, levels with `memberCount`, All member,
 *     `(none)` flags and relative time presets), `relativeMembers`, and optional
 *     `cascadingPageMembers` when `query` is passed (for Nonempty page dropdowns).
 */
export async function cubeMembersForViewer(user: Viewer, cubeId: string, query?: AnyCubeQuery) {
  await ensureCubes();
  const scope = cubeScope(user, cubeId);
  if ("error" in scope) {
    const unknownCube = !getCube(cubeId);
    return {
      ok: false as const,
      error: scope.error,
      errorCode: (unknownCube ? "E_UNKNOWN_CUBE" : "E_SCOPE") as CubeErrorCode,
    };
  }
  try {
    const cube = getCube(cubeId);
    if (!cube) {
      return { ok: false as const, error: `Unbekannter Cube „[${cubeId}]“.`, errorCode: "E_UNKNOWN_CUBE" as CubeErrorCode };
    }
    if (query) {
      const qErr = cubeQueryError(cube, query);
      if (qErr) return { ok: false as const, error: qErr, errorCode: "E_QUERY_LIMIT" as CubeErrorCode };
    }
    if (isClickHouseConfigured()) {
      const def = await loadDefinition(cubeId);
      if (def) {
        const ch = await resolveClickHouseTarget(def);
        if (ch) {
          const payload = await loadClickHouseMembers(
            def,
            ch.target,
            cube,
            scope.teams,
            getClickHouseRunner(),
            { query },
          );
          return { ok: true as const, ...payload };
        }
      }
    }
    const data = await loadCubeIndex(cubeId, scope.teams);
    const today = data.source === "sample" ? SAMPLE_TODAY : todayBerlin();
    const parts = TIME_PARTS.filter((p) => cube.dimensions.some((d) => d.kind === "time" && d.key === p));
    let cascading: Record<string, CascadingPageOption> | undefined;
    if (query) {
      cascading = cascadingPageMembers(cube, data.index, query, { today });
    }
    return {
      ok: true as const,
      members: dimensionMembers(cube, data.index),
      hierarchies: data.index.days.length > 0 ? timeHierarchies(data.index.days, parts) : {},
      properties: data.index.memberProperties,
      logicalDimensions: buildLogicalDimensionMembers(cube, data.index),
      relativeMembers: data.index.hasTime ? [...RELATIVE_TIME_PRESETS] : [],
      ...(cascading ? { cascadingPageMembers: cascading } : {}),
    };
  } catch (err) {
    if (isCubeQueryError(err)) {
      return { ok: false as const, error: err.message, errorCode: err.code };
    }
    console.error(JSON.stringify({ event: "cube_facts_failed", cube: cubeId, error: String(err) }));
    return {
      ok: false as const,
      error: "Die Daten sind gerade nicht erreichbar.",
      errorCode: "E_SOURCE_UNAVAILABLE" as CubeErrorCode,
    };
  }
}

/**
 * Drill-through for the viewer: returns the underlying source rows matching a
 * clicked cell of a v1 or v2 cube query, strictly enforced by `cubeScope`
 * (per-person cubes return only rows of teams where the viewer has the
 * per-person right).
 */
export async function drillThroughForViewer(
  user: Viewer,
  cubeId: string,
  query: AnyCubeQuery,
  cell: DrillThroughCell,
  limit?: number,
): Promise<
  | { ok: true; result: DrillThroughResult; sourceLabel: string }
  | { ok: false; error: string; errorCode?: CubeErrorCode }
> {
  await ensureCubes();
  const scope = cubeScope(user, cubeId);
  if ("error" in scope) {
    const unknownCube = !getCube(cubeId);
    return { ok: false, error: scope.error, errorCode: unknownCube ? "E_UNKNOWN_CUBE" : "E_SCOPE" };
  }
  try {
    const def = await loadDefinition(cubeId);
    const table = def ? await loadSourceTable(def.source) : null;
    if (!def || !table) {
      return {
        ok: false,
        error: "Die Datenquelle für diesen Cube ist nicht verfügbar.",
        errorCode: "E_SOURCE_UNAVAILABLE",
      };
    }
    const cube = getCube(cubeId);
    if (isClickHouseConfigured() && cube) {
      const ch = await resolveClickHouseTarget(def);
      if (ch) {
        const res = await executeClickHouseDrillThrough(
          def,
          ch.bronzeTarget,
          cube,
          query,
          cell,
          scope.teams,
          getClickHouseRunner(),
          { limit, today: ch.isSample ? SAMPLE_TODAY : todayBerlin() },
        );
        if (!res.ok) return res;
        return { ok: true, result: res.result, sourceLabel: ch.sourceLabel };
      }
    }
    const today = def.source === "sample" ? SAMPLE_TODAY : todayBerlin();
    const res = drillThroughRows(def, table.rows, query, cell, scope.teams ?? undefined, limit, cube, { today });
    if (!res.ok) return res;
    return { ok: true, result: res.result, sourceLabel: table.info.label };
  } catch (err) {
    if (isCubeQueryError(err)) {
      return { ok: false, error: err.message, errorCode: err.code };
    }
    console.error(JSON.stringify({ event: "cube_drillthrough_failed", cube: cubeId, error: String(err) }));
    return { ok: false, error: "Die Detaildaten sind gerade nicht erreichbar.", errorCode: "E_SOURCE_UNAVAILABLE" };
  }
}

/**
 * Runs every `<QueryCube … />` of a report for the viewer. The result map is keyed
 * by `resultKey` and handed to the widgets, so no facts are shipped to the browser.
 */
export async function resolveReportCubes(user: Viewer, mdx: string): Promise<Record<string, CubeAnswer>> {
  await ensureCubes();
  const out: Record<string, CubeAnswer> = {};
  await Promise.all([
    ...queryCubeProps(mdx).map(async (p) => {
      if (!p.cube || (!p.spec && !p.query)) return;
      const key = resultKey(p.cube, p.spec, p.query);
      if (key in out) return;
      if (p.spec) {
        const parsed = parseQuerySpec(p.spec, { allowV2: true });
        out[key] = parsed.ok ? await runCubeForViewer(user, p.cube, parsed.query) : { ok: false, error: parsed.error };
      } else if (p.query) {
        out[key] = await runMdxForViewer(user, p.cube, p.query);
      }
    }),
    (async () => {
      const sqlResults = await resolveReportSql(
        { sub: user.sub ?? "viewer", role: user.role, teams: user.teams, memberships: user.memberships },
        mdx,
      );
      Object.assign(out, sqlResults);
    })(),
  ]);
  return out;
}
