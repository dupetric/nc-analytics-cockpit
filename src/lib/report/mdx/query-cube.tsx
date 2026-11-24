"use client";

import { CubeTable, CubeView } from "@/components/report/CubeView";
import { resultKey } from "@/lib/cube/query";
import { chartKindOf } from "@/lib/report/editor/builder/spec";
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
 * message instead of crashing the report.
 */
export function QueryCube({
  cube,
  spec,
  query,
  chart,
  table,
  title,
  description,
}: {
  cube: string;
  spec?: string;
  query?: string;
  chart?: string;
  table?: string;
  title?: string;
  description?: string;
}) {
  const data = useReportData();
  const run = data?.cubeResults[resultKey(cube, spec, query)] ?? (data && !spec && query ? data.runCube(cube, query) : null);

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
  // reports of the first builder: chart="auto|off|bar|line", table always below the chart
  const legacy = !spec;
  const kind = chartKindOf(legacy && (chart === undefined || chart === "auto") ? undefined : chart, result.rows.length);
  const withTable = kind !== "table" && (legacy || table === "on");

  return (
    <div className="card cube-card">
      {/* a builder report is one analysis: without an own heading the page title says what it is */}
      {(title || legacy) && <h3>{title ?? result.cubeLabel}</h3>}
      {description && <div className="sub">{description}</div>}
      {/* the page filters of the editor, read-only: a finished report is computed once per spec */}
      {origin.pageLine && <p className="cube-pages">{origin.pageLine}</p>}
      <CubeView result={result} chart={kind} />
      {withTable && result.rows.length > 0 && <CubeTable result={result} />}
      {origin.sourceLabel && (
        <div className="src-note">
          Cube {result.cubeLabel} · Quelle: {origin.sourceLabel}
          {origin.source === "sample" ? " (Beispieldaten)" : ""}
        </div>
      )}
    </div>
  );
}
