import "server-only";
import type { AvailableReport, BoardTile } from "@/components/dashboard/TileGrid";
import { ensureCubes } from "@/lib/cube/definition-store";
import { runCubeForViewer } from "@/lib/cube/resolve";
import { anyAnalysisFromMdx } from "@/lib/report/editor/builder/spec";
import { listReportsFor, loadViewReport } from "@/lib/report/reader";
import { executeSqlForViewer } from "@/lib/sql/execute";
import { sqlReportFromMdx } from "@/lib/sql/guard";
import type { User } from "@/lib/session";
import { widgetOf } from "./home-sections";
import { placeTiles, type DashboardTile } from "./store";

/**
 * The tiles of a board (a dashboard or a person's start page) for one viewer:
 * every report runs on the server with the viewer's rights, exactly as on the
 * report's own page. A report the viewer may not see (or that was withdrawn)
 * comes back with `title: null` and shows as "nicht verfügbar".
 */
export async function boardTilesFor(user: User, tiles: DashboardTile[]): Promise<BoardTile[]> {
  await ensureCubes();
  return Promise.all(
    placeTiles(tiles).map(async (tile): Promise<BoardTile> => {
      // a widget of the start page: rendered on the page itself, nothing to run here
      const widget = widgetOf(tile.report);
      if (widget) return { ...tile, title: widget.label, widget: widget.key };
      const report = await loadViewReport(user, tile.report);
      if (!report) return { ...tile, title: null };
      const base = { ...tile, title: report.meta.title, description: report.meta.description };
      const analysis = anyAnalysisFromMdx(report.content);
      if (analysis) {
        const run = await runCubeForViewer(user, analysis.cube, analysis.query);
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
}

/** The published reports this viewer may see: what can be put on a board. */
export async function availableReportsFor(user: User): Promise<AvailableReport[]> {
  return (await listReportsFor(user)).filter((r) => r.status !== "draft").map((r) => ({ slug: r.slug, title: r.title, chart: r.chart, cubeLabel: r.cubeLabel }));
}
