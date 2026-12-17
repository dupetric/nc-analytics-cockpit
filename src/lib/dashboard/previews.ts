import { cache } from "react";
import type { User } from "@/lib/session";
import { runCubeForViewer } from "@/lib/cube/resolve";
import { anyAnalysisFromMdx, type ChartKind } from "@/lib/report/editor/builder/spec";
import { loadViewReport } from "@/lib/report/reader";
import { executeSqlForViewer } from "@/lib/sql/execute";
import { sqlReportFromMdx } from "@/lib/sql/guard";

/** At most this many points per series and series per preview: enough for a shape. */
const MAX_POINTS = 24;
const MAX_SERIES = 3;

/**
 * What the thumbnail of a dashboard tile draws: the chart kind and a few
 * numbers of the report's result – never labels, members or per-row text.
 * `value` is the first number, for a KPI or gauge.
 */
export type TilePreview =
  | { kind: "chart"; chart: ChartKind; series: (number | null)[][]; value: number | null; unit?: string }
  | { kind: "empty" };

/** Evenly picks at most `max` entries, keeping the first and the last. */
function sample<T>(items: T[], max: number): T[] {
  if (items.length <= max) return items;
  const step = (items.length - 1) / (max - 1);
  return Array.from({ length: max }, (_, i) => items[Math.round(i * step)]);
}

/**
 * The preview of one report for the dashboard list, computed on the server with
 * the viewer's rights – the same checks as the dashboard page (`loadViewReport`,
 * `runCubeForViewer`). A report the viewer may not see, a non-builder report or
 * a failed query gives "empty". `cache` runs a report only once per request, even
 * when several dashboards show it; the cube facts themselves are cached in memory
 * (`live-facts.ts`), so a preview is an in-memory aggregation.
 */
export const tilePreview = cache(async (user: User, slug: string): Promise<TilePreview> => {
  const report = await loadViewReport(user, slug);
  if (!report) return { kind: "empty" };
  const analysis = anyAnalysisFromMdx(report.content);
  if (analysis) {
    const run = await runCubeForViewer(user, analysis.cube, analysis.query);
    if (!run.ok || run.result.rows.length === 0) return { kind: "empty" };
    const { rows, columnMeta } = run.result;
    const cols = columnMeta.slice(0, MAX_SERIES).map((_, i) => i);
    const picked = sample(rows, MAX_POINTS);
    return {
      kind: "chart",
      chart: analysis.chart,
      series: cols.map((i) => picked.map((r) => r.values[i] ?? null)),
      value: rows[0].values[0] ?? null,
      unit: columnMeta[0]?.unit,
    };
  }
  const sqlReport = sqlReportFromMdx(report.content);
  if (!sqlReport) return { kind: "empty" };
  const sqlRun = await executeSqlForViewer(user, sqlReport.sql, { skipRateLimit: true, label: report.meta.title });
  if (!sqlRun.ok || sqlRun.cubeResult.rows.length === 0) return { kind: "empty" };
  const { rows, columnMeta } = sqlRun.cubeResult;
  const cols = columnMeta.slice(0, MAX_SERIES).map((_, i) => i);
  const picked = sample(rows, MAX_POINTS);
  return {
    kind: "chart",
    chart: sqlReport.chart,
    series: cols.map((i) => picked.map((r) => r.values[i] ?? null)),
    value: rows[0].values[0] ?? null,
    unit: columnMeta[0]?.unit,
  };
});
