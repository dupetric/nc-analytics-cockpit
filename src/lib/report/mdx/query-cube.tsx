"use client";

import { useMemo } from "react";
import { CubeView } from "@/components/report/CubeView";
import { resultKey } from "@/lib/cube/query";
import { axisOptionsFrom, chartKindOf, seriesStylesFrom } from "@/lib/report/editor/builder/spec";
import { renderMarkdown } from "@/lib/report/markdown";
import { useReportData } from "./context";

/**
 * Allowlisted cube widget: one analysis from the report builder.
 *
 *   <QueryCube cube="eingang" spec='{"measures":["eingang"],"rows":["Zeit"]}' chart="line" title="Eingang pro Woche" />
 *
 * `spec` is the structured query of the builder. Old reports carry an MDX-subset
 * `query="SELECT …"` instead; both run through the same engine. The query was
 * already run on the server with the viewer's rights (`resolveReportCubes`), this
 * component only shows the result. A broken or forbidden query is shown as a
 * message instead of crashing the report. The chart options of the builder are
 * flat attributes: `labels="on"` (eazyBI "Data labels") and
 * `axisTitle`/`axisMin`/`axisMax`/`axisStep` (eazyBI "Axes options"); `series`
 * is JSON with the color and value axis per series (legend entry).
 */
export function QueryCube({
  cube,
  spec,
  query,
  chart,
  title,
  description,
  labels,
  axisTitle,
  axisMin,
  axisMax,
  axisStep,
  series,
}: {
  cube: string;
  spec?: string;
  query?: string;
  chart?: string;
  title?: string;
  /** Markdown description of the analysis, under the title */
  description?: string;
  labels?: string;
  axisTitle?: string;
  axisMin?: string;
  axisMax?: string;
  axisStep?: string;
  series?: string;
}) {
  const data = useReportData();
  const run = data?.cubeResults[resultKey(cube, spec, query)] ?? (data && !spec && query ? data.runCube(cube, query) : null);
  // the string attributes of the tag, once – the widget re-renders on context changes
  const axis = useMemo(() => axisOptionsFrom(axisTitle, axisMin, axisMax, axisStep), [axisTitle, axisMin, axisMax, axisStep]);
  const styles = useMemo(() => seriesStylesFrom(series), [series]);

  if (!run || !run.ok) {
    return (
      <div className="card preview-error">
        <h3>{title ?? "Auswertung"}</h3>
        <p className="empty">{run ? run.error : "Diese Auswertung konnte nicht berechnet werden."}</p>
      </div>
    );
  }

  const result = run.result;
  // where the numbers come from and what they are limited to; only server-computed results carry it
  const origin = run as { source?: string; sourceLabel?: string; pageLine?: string };
  // reports of the first builder: chart="auto|off|bar|line"
  const legacy = !spec;
  const same = (a: string | undefined, b: string | undefined) => !!a && !!b && a.trim() === b.trim();
  const ownTitle = title && !same(title, data?.report?.title) ? title : undefined;
  const ownDescription = description && !same(description, data?.report?.description) ? description : undefined;
  const kind = chartKindOf(legacy && (chart === undefined || chart === "auto") ? undefined : chart, result.rows.length);

  return (
    <div className="card cube-card">
      {/* a builder report is one analysis: without an own heading the page title says what it is;
          a title or description that only repeats the report's own is not shown twice */}
      {(ownTitle || legacy) && <h3>{ownTitle ?? result.cubeLabel}</h3>}
      {ownDescription && <div className="sub">{renderMarkdown(ownDescription)}</div>}
      {/* the page filters of the editor, read-only: a finished report is computed once per spec */}
      {origin.pageLine && <p className="cube-pages">{origin.pageLine}</p>}
      <CubeView result={result} chart={kind} labels={labels === "on" ? true : undefined} axis={axis} series={styles} />
      {origin.sourceLabel && (
        <div className="src-note">
          Cube {result.cubeLabel} · Quelle: {origin.sourceLabel}
          {origin.source === "sample" ? " (Beispieldaten)" : ""}
        </div>
      )}
    </div>
  );
}
