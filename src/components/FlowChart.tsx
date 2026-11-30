"use client";

import { useCallback, useMemo } from "react";
import type { Flow } from "@/lib/report/schema";
import { EChart, type ChartOption, type ChartTheme } from "./EChart";
import { fmt } from "./format";

const EMPTY = "-"; // ECharts' marker for "no value at this point"

type TooltipParam = { dataIndex: number };

export function FlowChart({ flow }: { flow: Flow }) {
  const history = Math.min(flow.incoming.length, flow.closed.length);
  const n = Math.min(flow.weeks.length, history + flow.forecast.length);
  const forecast = useMemo(() => flow.forecast.slice(0, n - history), [flow, n, history]);
  const range = forecast.length
    ? `${fmt(Math.min(...forecast.map((f) => f.low)))}–${fmt(Math.max(...forecast.map((f) => f.high)))}`
    : "";

  const build = useCallback(
    (t: ChartTheme): ChartOption => {
      const weeks = flow.weeks.slice(0, n);
      const last = flow.incoming[history - 1];
      const pad = (k: number) => Array<number | string>(k).fill(EMPTY);
      // Forecast series start at the last real week so the lines connect
      const fc = (pick: (f: Flow["forecast"][number]) => number) => [...pad(history - 1), last, ...forecast.map(pick)];
      const low = fc((f) => f.low);
      const width = [...pad(history - 1), 0, ...forecast.map((f) => f.high - f.low)];

      return {
        grid: { left: 8, right: 16, top: 28, bottom: 4, containLabel: true },
        tooltip: {
          trigger: "axis",
          axisPointer: { type: "line", lineStyle: { color: t.ink3, type: "dashed" } },
          formatter: (raw: unknown) => {
            const i = (raw as TooltipParam[])[0]?.dataIndex ?? 0;
            const rows: string[] = [`<b>${weeks[i]}</b>`];
            if (i < history) {
              rows.push(`Eingang: <b>${fmt(flow.incoming[i])}</b>`, `Geschlossen: <b>${fmt(flow.closed[i])}</b>`);
            } else {
              const f = forecast[i - history];
              rows.push(`Prognose: <b>${fmt(f.mid)}</b>`, `80 %-Band: ${fmt(f.low)}–${fmt(f.high)}`);
            }
            rows.push(`<span style="color:${t.bad}">Kapazität: ${fmt(flow.capacityPerWeek)}</span>`);
            return rows.join("<br>");
          },
        },
        xAxis: {
          type: "category",
          data: weeks,
          boundaryGap: false,
          axisLine: { lineStyle: { color: t.line } },
          axisTick: { show: false },
          axisLabel: { color: t.ink2, interval: 1, margin: 12 },
        },
        yAxis: {
          type: "value",
          min: (v: { min: number }) => Math.floor((v.min - 10) / 50) * 50,
          max: (v: { max: number }) => Math.ceil((v.max + 10) / 50) * 50,
          splitNumber: 3,
          splitLine: { lineStyle: { color: t.line } },
          axisLabel: { color: t.ink2, formatter: (v: number) => fmt(v) },
        },
        series: [
          {
            name: "Eingang",
            type: "line",
            data: [...flow.incoming.slice(0, history), ...pad(n - history)],
            // Eingang and its forecast in the accent, Geschlossen in lime: the two lines must
            // not look alike (they were two shades of teal)
            color: t.accent,
            lineStyle: { width: 2.2 },
            symbol: "circle",
            symbolSize: 5,
            showSymbol: false,
            markLine: {
              silent: true,
              symbol: "none",
              data: [
                // Where real data ends and the forecast begins
                {
                  xAxis: weeks[history - 1],
                  lineStyle: { color: t.ink3, type: "dashed", width: 1 },
                  label: { formatter: "Datenstand", color: t.ink2, position: "end" },
                },
                {
                  yAxis: flow.capacityPerWeek,
                  lineStyle: { color: t.bad, type: [2, 4], width: 1.5 },
                  label: { formatter: `≈ ${fmt(flow.capacityPerWeek)} / Woche`, color: t.bad, position: "insideEndTop" },
                },
              ],
            },
          },
          {
            name: "Geschlossen",
            type: "line",
            data: [...flow.closed.slice(0, history), ...pad(n - history)],
            color: t.lime,
            lineStyle: { width: 2 },
            symbol: "circle",
            symbolSize: 5,
            showSymbol: false,
          },
          // 80 % band: invisible base at "low", then the band width stacked on top
          {
            name: "band-low",
            type: "line",
            stack: "band",
            data: low,
            lineStyle: { opacity: 0 },
            symbol: "none",
            silent: true,
          },
          {
            name: "band",
            type: "line",
            stack: "band",
            data: width,
            lineStyle: { opacity: 0 },
            areaStyle: { color: t.accent, opacity: 0.16 },
            symbol: "none",
            silent: true,
          },
          {
            name: "Prognose",
            type: "line",
            data: fc((f) => f.mid),
            color: t.accent,
            lineStyle: { width: 2, type: [5, 4] },
            symbol: "circle",
            symbolSize: 5,
            showSymbol: false,
          },
        ],
      };
    },
    [flow, history, n, forecast],
  );

  return (
    <div className="card" id="fluss">
      <h3>Ticketfluss und Prognose</h3>
      <div className="sub">
        Eingehende und geschlossene Tickets pro Woche, mit Vorhersage für die nächsten {forecast.length} Wochen
      </div>
      <div className="legend">
        <span><i style={{ background: "var(--accent)" }} />Eingang</span>
        <span><i style={{ background: "var(--lime)" }} />Geschlossen</span>
        <span><i style={{ background: "var(--accent)", opacity: 0.35, height: 8 }} />Prognose Eingang (80 %-Band)</span>
        <span><i style={{ background: "var(--bad)" }} />Kapazität bei aktueller Besetzung</span>
      </div>
      <EChart
        build={build}
        height={280}
        ariaLabel={`Wochenverlauf Eingang und Abschlüsse; Prognose ${range} Tickets pro Woche, Kapazität ${fmt(flow.capacityPerWeek)}`}
      />
    </div>
  );
}
