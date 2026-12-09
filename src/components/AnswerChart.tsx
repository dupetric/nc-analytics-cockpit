"use client";

import { useCallback } from "react";
import type { AnswerChart as Chart } from "@/lib/ask";
import { EChart, type ChartOption, type ChartTheme } from "./EChart";
import { barData } from "./bars";
import { fmt } from "./format";

/** Text from the model goes into an HTML tooltip – escape it. */
function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

const palette = (t: ChartTheme) => [t.series[0], t.series[1], t.series[3], t.series[4]];

/** Chart the cockpit's AI added to an answer, drawn from the validated chart format. */
export function AnswerChart({ chart }: { chart: Chart }) {
  const horizontal = chart.type === "hbar";
  const unit = chart.unit ? `\u00A0${chart.unit}` : "";
  // A band only makes sense on a line chart; it takes the color of the dashed (forecast) series
  const band = chart.type === "line" ? chart.band : undefined;
  const dashed = chart.series.findIndex((s) => s.style === "dashed");
  const bandColorIndex = dashed < 0 ? 0 : dashed;

  const build = useCallback(
    (t: ChartTheme): ChartOption => {
      const colors = palette(t);
      const categoryAxis = {
        type: "category" as const,
        data: chart.categories,
        inverse: horizontal,
        axisLine: { lineStyle: { color: t.line } },
        axisTick: { show: false },
        axisLabel: { color: t.ink2, hideOverlap: true, rotate: !horizontal && chart.categories.length > 8 ? 35 : 0 },
      };
      const valueAxis = {
        type: "value" as const,
        splitLine: { lineStyle: { color: t.line } },
        axisLabel: { color: t.ink2, hideOverlap: true, formatter: (v: number) => fmt(v) },
      };
      return {
        color: colors,
        grid: { left: 8, right: horizontal ? 40 : 12, top: chart.series.length > 1 ? 32 : 12, bottom: 4, containLabel: true },
        legend:
          chart.series.length > 1 || band
            ? {
                top: 0,
                left: 0,
                icon: "roundRect",
                itemWidth: 10,
                itemHeight: 8,
                textStyle: { color: t.ink2 },
                // only the real series – the two helper series of the band stay out
                data: chart.series.map((s) => s.name),
              }
            : { show: false },
        tooltip: {
          trigger: "axis",
          axisPointer: { type: chart.type === "line" ? "line" : "shadow", shadowStyle: { color: t.hover } },
          formatter: (raw: unknown) => {
            const ps = raw as { dataIndex: number }[];
            const i = ps[0]?.dataIndex ?? 0;
            const rows = [`<b>${esc(chart.categories[i])}</b>`];
            chart.series.forEach((s, k) => {
              const v = s.values[i];
              if (v != null) rows.push(`<span style="color:${colors[k]}">●</span> ${esc(s.name)}: <b>${esc(fmt(v) + unit)}</b>`);
            });
            const lo = band?.low[i];
            const hi = band?.high[i];
            if (band && lo != null && hi != null) rows.push(`<span style="color:${t.ink3}">${esc(band.name)}: ${esc(`${fmt(lo)}–${fmt(hi)}${unit}`)}</span>`);
            return rows.join("<br>");
          },
        },
        xAxis: horizontal ? valueAxis : categoryAxis,
        yAxis: horizontal ? categoryAxis : valueAxis,
        series: [
          ...chart.series.map((s) => ({
            name: s.name,
            type: chart.type === "line" ? ("line" as const) : ("bar" as const),
            data: chart.type === "line" ? s.values.map((v) => (v == null ? "-" : v)) : barData(s.values.map((v) => (v == null ? ("-" as const) : v)), horizontal, horizontal && chart.series.length === 1),
            barMaxWidth: 18,
            lineStyle: { width: 2.2, type: s.style === "dashed" ? ([6, 4] as number[]) : ("solid" as const) },
            symbolSize: 6,
            label:
              horizontal && chart.series.length === 1
                ? { show: true, position: "right" as const, color: t.ink2, fontSize: 11.5, formatter: (p: unknown) => fmt((p as { value: number }).value) }
                : undefined,
            labelLayout: horizontal && chart.series.length === 1 ? { hideOverlap: true } : undefined,
          })),
          // Band: an invisible base at "low", then the width stacked on top as a shaded area
          ...(band
            ? [
                {
                  name: "band-low",
                  type: "line" as const,
                  stack: "band",
                  data: band.low.map((v) => (v == null ? "-" : v)),
                  lineStyle: { opacity: 0 },
                  symbol: "none",
                  silent: true,
                },
                {
                  name: "band-width",
                  type: "line" as const,
                  stack: "band",
                  data: band.low.map((lo, i) => {
                    const hi = band.high[i];
                    return lo == null || hi == null ? "-" : Math.max(0, hi - lo);
                  }),
                  lineStyle: { opacity: 0 },
                  areaStyle: { color: colors[bandColorIndex], opacity: 0.18 },
                  symbol: "none",
                  silent: true,
                },
              ]
            : []),
        ],
      };
    },
    [chart, horizontal, unit, band, bandColorIndex],
  );

  const height = horizontal ? Math.max(140, chart.categories.length * 28 + 40) : 240;
  return (
    <div className="answer-chart">
      <div className="answer-chart-title">{chart.title}</div>
      <EChart build={build} height={height} ariaLabel={chart.title} />
    </div>
  );
}
