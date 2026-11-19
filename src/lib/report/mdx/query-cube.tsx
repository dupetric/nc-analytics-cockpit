"use client";

import { useCallback, useMemo } from "react";
import { EChart, type ChartOption, type ChartTheme } from "@/components/EChart";
import { fmt } from "@/components/format";
import type { CubeResult } from "@/lib/cube/eval";
import { useReportData } from "./context";

/**
 * Allowlisted cube-query widget — the render half of the MDX-subset engine.
 *
 * Usage in a report:
 *
 *   <QueryCube cube="tickets" query="SELECT {Measures.offene} ON COLUMNS, {[Alter].Members} ON ROWS FROM [tickets]" />
 *   <QueryCube cube="eingang" query="..." chart="line" />
 *
 * The query runs through the SAME parse + sandbox-evaluate pipeline as the
 * publish guard (`runCubeQuery`), scoped to the report's team snapshot. Nothing
 * user-provided is ever evaluated as code; a broken or disallowed query is
 * shown as a German error card instead of crashing the report.
 *
 * Optional `chart` prop: "auto" (chart when it makes sense, default), "bar",
 * "line" or "off" (table only).
 */
export function QueryCube({
  cube,
  query,
  chart = "auto",
  title,
}: {
  cube: string;
  query: string;
  chart?: string;
  title?: string;
}) {
  const data = useReportData();
  const run = data ? data.runCube(cube, query) : null;

  const kind = (/^(auto|bar|line|off)$/.exec(chart ?? "")?.[1] ?? "auto") as "auto" | "bar" | "line" | "off";

  const resultError = useMemo(() => {
    if (!run) return "Für die Cube-Vorschau fehlt der Datenstand des Teams.";
    return run.ok ? null : run.error;
  }, [run]);

  const result = run?.ok ? (run as { ok: true; result: CubeResult }).result : undefined;
  const chartable = !!result && kind !== "off" && result.rows.length > 0;
  const chartKind = kind === "auto" ? (result && result.rows.length > 3 ? "line" : "bar") : kind;

  const build = useCallback(
    (t: ChartTheme): ChartOption => {
      const res = result as CubeResult;
      const categories = res.rows.map((r) => r.label);
      const series = res.columns.map((col, ci) => ({
        name: col,
        type: chartKind,
        data: res.rows.map((r) => r.values[ci]),
        itemStyle: ci === 1 ? { color: t.accent2, borderRadius: [4, 4, 0, 0] } : { color: t.accent, borderRadius: [4, 4, 0, 0] },
        color: ci === 1 ? t.accent2 : t.accent,
        lineStyle: { width: 2.2 },
        symbol: "circle",
        symbolSize: 6,
        areaStyle: chartKind === "line" ? { color: ci === 1 ? t.accent2 : t.accent, opacity: 0.08 } : undefined,
      }));
      return {
        grid: { left: 8, right: 16, top: 34, bottom: 4, containLabel: true },
        legend: {
          top: 0,
          right: 0,
          textStyle: { color: t.ink2, fontSize: 11.5 },
          icon: "roundRect",
          itemWidth: 12,
          itemHeight: 6,
        },
        tooltip: {
          trigger: "axis",
          axisPointer: { type: "line", lineStyle: { color: t.ink3, type: "dashed" } },
          formatter: (raw: unknown) => {
            const items = (raw as { dataIndex: number; seriesName?: string; value?: number | null }[]).map((p) => {
              const v = p.value ?? null;
              return `${p.seriesName ?? ""}: <b>${v === null ? "–" : fmt(v)}</b>`;
            });
            const i = (raw as { dataIndex: number }[])[0]?.dataIndex ?? 0;
            return `<b>${categories[i] ?? ""}</b><br>${items.join("<br>")}`;
          },
        },
        xAxis: {
          type: "category",
          data: categories,
          axisLine: { lineStyle: { color: t.line } },
          axisTick: { show: false },
          axisLabel: { color: t.ink2, margin: 12 },
        },
        yAxis: {
          type: "value",
          splitLine: { lineStyle: { color: t.line } },
          axisLabel: { color: t.ink2, formatter: (v: number) => fmt(v) },
        },
        series,
      } as ChartOption;
    },
    [result, chartKind],
  );

  if (resultError) {
    return (
      <div className="card preview-error">
        <h3>{title ?? `Cube „[${cube}]“`}</h3>
        <p className="empty">{resultError}</p>
        <code className="cube-query">{query}</code>
      </div>
    );
  }

  if (!result) return null;

  return (
    <div className="card">
      <h3>{title ?? result.cubeLabel}</h3>
      {chartable && (
        <div className="cube-chart">
          <EChart build={build} height={240} ariaLabel={`${title ?? result.cubeLabel} – ${result.columns.join(", ")}`} />
        </div>
      )}
      <div className="tablewrap">
        <table>
          <thead>
            <tr>
              <th>Zeile</th>
              {result.columns.map((c) => (
                <th key={c} className="n">
                  {c}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {result.rows.map((row) => (
              <tr key={row.key}>
                <td>{row.label}</td>
                {row.values.map((v, i) => (
                  <td key={i} className="n">
                    {v === null ? "–" : fmt(v)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
