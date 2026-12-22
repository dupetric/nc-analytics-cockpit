"use client";

import { useCallback, useMemo } from "react";
import type { WeeklyFlow as Weekly } from "@/lib/tidi/situation";
import { EChart, type ChartOption, type ChartTheme } from "./EChart";
import { fmt } from "./format";

type SeriesKey = "incoming" | "closed" | "reopened";

// Eingang (series 2) next to Geschlossen (series 1), Wiedereröffnet (calmer series token)
const ALL_SERIES: { key: SeriesKey; label: string; cssVar: string; color: (t: ChartTheme) => string }[] = [
  { key: "incoming", label: "Eingang", cssVar: "--chart-2", color: (t) => t.series[1] },
  { key: "closed", label: "Geschlossen", cssVar: "--chart-1", color: (t) => t.series[0] },
  { key: "reopened", label: "Wiedereröffnet", cssVar: "--chart-reopen", color: (t) => t.chartReopen },
];

/** Tickets per calendar week, live from TiDi. The running week is drawn lighter. */
export function WeeklyFlow({ weekly, scopeLabel }: { weekly: Weekly; scopeLabel: string }) {
  const n = weekly.weeks.length;
  // TiDi only has incoming Tickets system-wide ("Alle Teams") and for the last 30 days
  const hasIncoming = weekly.incoming.some((v) => v != null);
  const series = useMemo(() => ALL_SERIES.filter((s) => s.key !== "incoming" || hasIncoming), [hasIncoming]);
  // First week with incoming numbers (moves forward as TiDi's 30-day window moves), e.g. "KW 43"
  const firstIncoming = weekly.weeks[weekly.incoming.findIndex((v) => v != null)];

  const build = useCallback(
    (t: ChartTheme): ChartOption => ({
      grid: { left: 8, right: 8, top: 16, bottom: 4, containLabel: true },
      tooltip: {
        trigger: "axis",
        axisPointer: { type: "shadow", shadowStyle: { color: t.hover } },
        formatter: (raw: unknown) => {
          const i = (raw as { dataIndex: number }[])[0]?.dataIndex ?? 0;
          const closed = weekly.closed[i] ?? 0;
          const reopened = weekly.reopened[i] ?? 0;
          const incoming = weekly.incoming[i];
          const running = i === n - 1 ? " · läuft noch" : "";
          const rows = [`<b>${weekly.weeks[i]}</b> <span style="color:${t.ink3}">${weekly.spans[i]}${running}</span>`];
          if (hasIncoming) {
            rows.push(
              incoming == null
                ? `Eingang: <span style="color:${t.ink3}">nicht verfügbar</span>`
                : `Eingang: <b>${fmt(incoming)}</b> <span style="color:${t.ink3}">(${incoming - closed >= 0 ? "+" : ""}${fmt(incoming - closed)} zu Geschlossen)</span>`,
            );
          }
          rows.push(
            `Geschlossen: <b>${fmt(closed)}</b>`,
            `Wiedereröffnet: <b>${fmt(reopened)}</b>${closed ? ` (${fmt(Math.round((reopened / closed) * 1000) / 10)}\u00A0%)` : ""}`,
          );
          return rows.join("<br>");
        },
      },
      xAxis: {
        type: "category",
        data: weekly.weeks,
        axisLine: { lineStyle: { color: t.line } },
        axisTick: { show: false },
        // hide overlapping week labels on narrow viewports; tilt when there are many
        axisLabel: { color: t.ink2, hideOverlap: true, rotate: n > 14 ? 45 : 0, margin: 10 },
      },
      yAxis: {
        type: "value",
        splitNumber: 4,
        splitLine: { lineStyle: { color: t.line } },
        axisLabel: { color: t.ink2, hideOverlap: true, formatter: (v: number) => fmt(v) },
      },
      series: series.map((s) => ({
        name: s.label,
        type: "bar" as const,
        barMaxWidth: 18,
        barGap: "15%",
        itemStyle: { color: s.color(t), borderRadius: [4, 4, 0, 0] },
        // "-" = no value (incoming outside TiDi's 30 days), so no bar instead of a 0
        data: weekly[s.key].map((v, i) => (v == null ? "-" : { value: v, itemStyle: i === n - 1 ? { opacity: 0.45 } : undefined })),
      })),
    }),
    [weekly, n, hasIncoming, series],
  );

  return (
    <div className="card" id="fluss">
      <h3>Ticketfluss pro Kalenderwoche</h3>
      <div className="sub">
        {scopeLabel}: {hasIncoming ? "Eingang, geschlossene und wiedereröffnete" : "geschlossene und wiedereröffnete"} Tickets je KW,
        seit Beginn der Daten. Die laufende Woche ({weekly.weeks[n - 1]}) ist heller dargestellt, weil sie noch nicht
        abgeschlossen ist.
        {hasIncoming &&
          ` Den Eingang liefert die Quelle nur für die letzten 30 Tage, deshalb gibt es ihn erst ab ${firstIncoming} – für ältere Wochen fehlt dieser Balken.`}
      </div>
      <div className="legend">
        {series.map((s) => (
          <span key={s.key}>
            <i style={{ background: `var(${s.cssVar})`, height: 8 }} />
            {s.label}
            {s.key === "incoming" && firstIncoming && <span className="legend-note"> (erst ab {firstIncoming})</span>}
          </span>
        ))}
      </div>
      {n === 0 ? (
        <p className="empty">Für diese Auswahl liefert die Quelle noch keine Wochenwerte.</p>
      ) : (
        <EChart build={build} height={280} ariaLabel={`Tickets pro Kalenderwoche, ${weekly.weeks[0]} bis ${weekly.weeks[n - 1]}`} />
      )}
      <div className="src-note">
        {hasIncoming ? "Live." : "Live. Einen Eingang pro Team liefert die Quelle nicht; er ist nur unter „Alle Teams“ zu sehen."}
      </div>
    </div>
  );
}
