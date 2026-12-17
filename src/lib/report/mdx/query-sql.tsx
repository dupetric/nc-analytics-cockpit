"use client";

import { useMemo } from "react";
import { CubeView } from "@/components/report/CubeView";
import { axisOptionsFrom, chartKindOf, seriesStylesFrom } from "@/lib/report/editor/builder/spec";
import { renderMarkdown } from "@/lib/report/markdown";
import { sqlResultKey } from "@/lib/sql/guard";
import { useReportData } from "./context";

/**
 * Allowlisted ClickHouse SQL widget: one SQL-authored analysis from the SQL Workbench.
 *
 *   <QuerySql sqlB64="U0VMRUNUICo..." chart="bar" title="Tickets pro Team" />
 *
 * The SQL is Base64-encoded so `<`, `>`, `{`, `}` and newlines never interfere with
 * `next-mdx-remote` (`blockJS`). Execution ALWAYS happens server-side inside the
 * viewer's isolated ClickHouse 24.8 sandbox (`resolveReportSql` via `resolveReportCubes`).
 */
export function QuerySql({
  sqlB64,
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
  sqlB64: string;
  chart?: string;
  title?: string;
  description?: string;
  labels?: string;
  axisTitle?: string;
  axisMin?: string;
  axisMax?: string;
  axisStep?: string;
  series?: string;
}) {
  const data = useReportData();
  const run = sqlB64 ? data?.cubeResults[sqlResultKey(sqlB64)] ?? null : null;
  const axis = useMemo(() => axisOptionsFrom(axisTitle, axisMin, axisMax, axisStep), [axisTitle, axisMin, axisMax, axisStep]);
  const styles = useMemo(() => seriesStylesFrom(series), [series]);

  if (!run || !run.ok) {
    return (
      <div className="card preview-error">
        <h3>{title ?? "SQL-Auswertung"}</h3>
        <p className="empty">{run ? run.error : "Diese SQL-Auswertung konnte nicht berechnet werden."}</p>
      </div>
    );
  }

  const result = run.result;
  const origin = run as { sourceLabel?: string };
  const same = (a: string | undefined, b: string | undefined) => !!a && !!b && a.trim() === b.trim();
  const ownTitle = title && !same(title, data?.report?.title) ? title : undefined;
  const ownDescription = description && !same(description, data?.report?.description) ? description : undefined;
  const kind = chartKindOf(chart, result.rows.length);

  return (
    <div className="card cube-card">
      {ownTitle && <h3>{ownTitle}</h3>}
      {ownDescription && <div className="sub">{renderMarkdown(ownDescription)}</div>}
      <CubeView result={result} chart={kind} labels={labels === "on" ? true : undefined} axis={axis} series={styles} />
      {origin.sourceLabel && (
        <div className="src-note">
          SQL-Abfrage · Quelle: {origin.sourceLabel}
        </div>
      )}
    </div>
  );
}
