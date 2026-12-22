"use client";

import { format } from "echarts/core";

import { useCallback, useMemo } from "react";
import { useTranslations } from "next-intl";
import type { Flow } from "@/lib/report/schema";
import { EChart, type ChartOption, type ChartTheme } from "./EChart";
import { fmt, keepUnits } from "./format";
import "./home.css";

const EMPTY = "-"; // ECharts' marker for "no value at this point"

type TooltipParam = { dataIndex: number };

type Props = {
  flow: Flow;
  headingLevel?: "h2" | "h3";
  teamLabel?: string;
  sourceNote?: string;
};

export function FlowChart({ flow, headingLevel = "h3", teamLabel, sourceNote }: Props) {
  const t = useTranslations("dashboard.weekly");
  const Heading = headingLevel;
  const history = Math.min(flow.incoming.length, flow.closed.length);
  const n = Math.min(flow.weeks.length, history + flow.forecast.length);
  const forecast = useMemo(() => flow.forecast.slice(0, Math.max(0, n - history)), [flow, n, history]);
  const range = forecast.length
    ? `${fmt(Math.min(...forecast.map((f) => f.low)))}–${fmt(Math.max(...forecast.map((f) => f.high)))}`
    : "";

  const build = useCallback(
    (th: ChartTheme): ChartOption => {
      const weeks = flow.weeks.slice(0, n);
      const last = flow.incoming[history - 1];
      const pad = (k: number) => Array<number | string>(Math.max(0, k)).fill(EMPTY);
      // Forecast series start at the last real week so the lines connect
      const fc = (pick: (f: Flow["forecast"][number]) => number) => [...pad(history - 1), last, ...forecast.map(pick)];
      const low = fc((f) => f.low);
      const width = [...pad(history - 1), 0, ...forecast.map((f) => f.high - f.low)];

      return {
        grid: { left: 8, right: 16, top: 28, bottom: 4, containLabel: true },
        tooltip: {
          trigger: "axis",
          axisPointer: { type: "line", lineStyle: { color: th.ink3, type: "dashed" } },
          formatter: (raw: unknown) => {
            const i = (raw as TooltipParam[])[0]?.dataIndex ?? 0;
            const rows: string[] = [`<b>${format.encodeHTML(weeks[i])}</b>`];
            if (i < history) {
              rows.push(`${t("incoming")}: <b>${fmt(flow.incoming[i])}</b>`, `${t("closed")}: <b>${fmt(flow.closed[i])}</b>`);
            } else {
              const f = forecast[i - history];
              if (f) {
                rows.push(
                  `${t("snapshotForecastLabel")}: <b>${fmt(f.mid)}</b>`,
                  `${t("snapshotBand")}: ${fmt(f.low)}–${fmt(f.high)}`,
                );
              }
            }
            rows.push(`<span style="color:${th.bad}">${t("snapshotCapShort")}: ${fmt(flow.capacityPerWeek)}</span>`);
            return rows.join("<br>");
          },
        },
        xAxis: {
          type: "category",
          data: weeks,
          boundaryGap: false,
          axisLine: { lineStyle: { color: th.line } },
          axisTick: { show: false },
          axisLabel: { color: th.ink2, hideOverlap: true, margin: 12 },
        },
        yAxis: {
          type: "value",
          min: (v: { min: number }) => Math.floor((v.min - 10) / 50) * 50,
          max: (v: { max: number }) => Math.ceil((v.max + 10) / 50) * 50,
          splitNumber: 3,
          splitLine: { lineStyle: { color: th.line } },
          axisLabel: { color: th.ink2, hideOverlap: true, formatter: (v: number) => fmt(v) },
        },
        series: [
          {
            name: t("incoming"),
            type: "line",
            data: [...flow.incoming.slice(0, history), ...pad(n - history)],
            color: th.series[0],
            lineStyle: { width: 2.2 },
            symbol: "circle",
            symbolSize: 5,
            showSymbol: false,
            markLine: {
              silent: true,
              symbol: "none",
              data: [
                {
                  xAxis: weeks[history - 1],
                  lineStyle: { color: th.ink3, type: "dashed", width: 1 },
                  label: { formatter: t("snapshotDataAsOf"), color: th.ink2, position: "end" },
                },
                {
                  yAxis: flow.capacityPerWeek,
                  lineStyle: { color: th.bad, type: [2, 4], width: 1.5 },
                  label: { formatter: `≈ ${fmt(flow.capacityPerWeek)} ${t("snapshotPerWeek")}`, color: th.bad, position: "insideEndTop" },
                },
              ],
            },
          },
          {
            name: t("closed"),
            type: "line",
            data: [...flow.closed.slice(0, history), ...pad(n - history)],
            color: th.series[1],
            lineStyle: { width: 2 },
            symbol: "circle",
            symbolSize: 5,
            showSymbol: false,
          },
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
            areaStyle: { color: th.series[0], opacity: 0.16 },
            symbol: "none",
            silent: true,
          },
          {
            name: t("snapshotForecastLabel"),
            type: "line",
            data: fc((f) => f.mid),
            color: th.series[0],
            lineStyle: { width: 2, type: [5, 4] },
            symbol: "circle",
            symbolSize: 5,
            showSymbol: false,
          },
        ],
      };
    },
    [flow, history, n, forecast, t],
  );

  return (
    <div className="card">
      <div className="hm-card-head">
        <div className="hm-card-title-wrap">
          <Heading className="hm-card-title">{t("snapshotTitle")}</Heading>
        </div>
      </div>

      {history === 0 ? (
        <p className="empty">{t("empty")}</p>
      ) : (
        <>
          <div className="hm-sub">
            {teamLabel ? t("snapshotSub", { team: teamLabel, weeks: forecast.length }) : keepUnits(t("snapshotSub", { team: t("title"), weeks: forecast.length }))}
          </div>
          <div className="legend">
            <span><i style={{ background: "var(--chart-1)" }} />{t("incoming")}</span>
            <span><i style={{ background: "var(--chart-2)" }} />{t("closed")}</span>
            <span><i style={{ background: "var(--chart-1)", opacity: 0.35, height: 8 }} />{keepUnits(t("snapshotForecast"))}</span>
            <span><i style={{ background: "var(--bad)" }} />{t("snapshotCapacity")}</span>
          </div>
          <EChart
            build={build}
            height={256}
            ariaLabel={t("snapshotAria", { range, capacity: fmt(flow.capacityPerWeek) })}
          />
          {sourceNote && <div className="src-note">{sourceNote}</div>}
        </>
      )}
    </div>
  );
}
