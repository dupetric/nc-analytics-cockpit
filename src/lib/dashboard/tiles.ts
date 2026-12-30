import "server-only";
import type { AvailableReport, BoardTile } from "@/components/dashboard/TileGrid";
import { getCube } from "@/lib/cube/cubes";
import { SAMPLE_SOURCE, SAMPLE_TODAY } from "@/lib/cube/dataset";
import { TEAM_KEY } from "@/lib/cube/definition";
import { ensureCubes, loadDefinition } from "@/lib/cube/definition-store";
import { runCubeForViewer } from "@/lib/cube/resolve";
import { cubeLogicalDimensions, TIME_DIM_KEY } from "@/lib/cube/schema";
import { todayBerlin } from "@/lib/cube/time";
import { anyAnalysisFromMdx } from "@/lib/report/editor/builder/spec";
import { listReportsFor, loadViewReport } from "@/lib/report/reader";
import { executeSqlForViewer } from "@/lib/sql/execute";
import { sqlReportFromMdx } from "@/lib/sql/guard";
import type { User } from "@/lib/session";
import {
  applyDashboardFiltersToQuery,
  type DashboardFilterMeta,
  type DashboardFilterState,
} from "./filters";
import { widgetOf } from "./home-sections";
import { placeTiles, type DashboardTile } from "./store";

/**
 * Evaluates all tiles of a dashboard with optional global filter overrides (`filters`),
 * returning both the rendered `BoardTile[]` and filter capability/application metadata.
 */
export async function boardTilesWithMetaFor(
  user: User,
  tiles: DashboardTile[],
  filters?: DashboardFilterState,
): Promise<{ tiles: BoardTile[]; filterMeta: DashboardFilterMeta }> {
  await ensureCubes();
  let hasTimeCube = false;
  let hasTeamCube = false;
  let appliedTileCount = 0;
  let totalCubeTiles = 0;

  const evaluated = await Promise.all(
    placeTiles(tiles).map(async (tile): Promise<BoardTile> => {
      // a widget of the start page: rendered on the page itself, nothing to run here
      const widget = widgetOf(tile.report);
      if (widget) return { ...tile, title: widget.label, widget: widget.key };
      const report = await loadViewReport(user, tile.report);
      if (!report) return { ...tile, title: null };
      const base = { ...tile, title: report.meta.title, description: report.meta.description };
      const analysis = anyAnalysisFromMdx(report.content);
      if (analysis) {
        totalCubeTiles++;
        const cube = getCube(analysis.cube);
        let effectiveQuery = analysis.query;
        if (cube) {
          const dims = cubeLogicalDimensions(cube);
          if (dims.some((d) => d.key === TIME_DIM_KEY)) hasTimeCube = true;
          if (dims.some((d) => d.key === TEAM_KEY)) hasTeamCube = true;
          const def = await loadDefinition(analysis.cube);
          const today = def?.source === SAMPLE_SOURCE.id ? SAMPLE_TODAY : todayBerlin();
          const overridden = applyDashboardFiltersToQuery(cube, analysis.query, filters, today);
          effectiveQuery = overridden.query;
          if (overridden.applied.length > 0) appliedTileCount++;
        }
        const run = await runCubeForViewer(user, analysis.cube, effectiveQuery);
        return run.ok
          ? { ...base, chart: analysis.chart, labels: analysis.labels, axis: analysis.axis, series: analysis.series, result: run.result }
          : { ...base, error: run.error };
      }
      const sqlReport = sqlReportFromMdx(report.content);
      if (sqlReport) {
        const run = await executeSqlForViewer(user, sqlReport.sql, { skipRateLimit: true, label: report.meta.title });
        return run.ok
          ? { ...base, chart: sqlReport.chart, labels: sqlReport.labels, axis: sqlReport.axis, series: sqlReport.series, result: run.cubeResult }
          : { ...base, error: run.error };
      }
      return { ...base, linkOnly: true };
    }),
  );

  return {
    tiles: evaluated,
    filterMeta: { hasTimeCube, hasTeamCube, appliedTileCount, totalCubeTiles },
  };
}

/**
 * The tiles of a board (a dashboard or a person's start page) for one viewer:
 * every report runs on the server with the viewer's rights, exactly as on the
 * report's own page. A report the viewer may not see (or that was withdrawn)
 * comes back with `title: null` and shows as "nicht verfügbar".
 */
export async function boardTilesFor(
  user: User,
  tiles: DashboardTile[],
  filters?: DashboardFilterState,
): Promise<BoardTile[]> {
  return (await boardTilesWithMetaFor(user, tiles, filters)).tiles;
}

/** The published reports this viewer may see: what can be put on a board. */
export async function availableReportsFor(user: User): Promise<AvailableReport[]> {
  return (await listReportsFor(user)).filter((r) => r.status !== "draft").map((r) => ({ slug: r.slug, title: r.title, chart: r.chart, cubeLabel: r.cubeLabel }));
}
