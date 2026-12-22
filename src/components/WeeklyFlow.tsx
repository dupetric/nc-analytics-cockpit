"use client";

import { useCallback, useMemo } from "react";
import { useTranslations } from "next-intl";
import type { WeeklyFlow as Weekly } from "@/lib/tidi/situation";
import { askCockpit } from "./askBus";
import { EChart, type ChartOption, type ChartTheme } from "./EChart";
import { fmt, keepUnits } from "./format";

type SeriesKey = "incoming" | "closed" | "reopened";

/** Tickets per calendar week, live from the connected data source. The running week is drawn lighter. */
export function WeeklyFlow({ weekly, scopeLabel }: { weekly: Weekly; scopeLabel: string }) {
  const t = useTranslations("dashboard.weekly");
  const n = weekly.weeks.length;
  // Incoming is only provided system-wide ("All teams") and for the source's 30-day window.
  const hasIncoming = weekly.incoming.some((v) => v != null);

  const series = useMemo(() => {
    const all: { key: SeriesKey; label: string; cssVar: string; color: (th: ChartTheme) => string }[] = [
      { key: "incoming", label: t("incoming"), cssVar: "--chart-2", color: (th) => th.series[1] },
      { key: "closed", label: t("closed"), cssVar: "--chart-1", color: (th) => th.series[0] },
      { key: "reopened", label: t("reopened"), cssVar: "--chart-reopen", color: (th) => th.chartReopen },
    ];
    return all.filter((s) => s.key !== "incoming" || hasIncoming);
  }, [hasIncoming, t]);

  const firstIncomingIdx = weekly.incoming.findIndex((v) => v != null);
  const firstIncoming = firstIncomingIdx >= 0 ? weekly.weeks[firstIncomingIdx] : undefined;

  // Summary metrics from the latest complete week (n - 2) and the running partial week (n - 1).
  const lastCompleteIdx = n >= 2 ? n - 2 : null;
  const lastCompleteClosed = lastCompleteIdx !== null ? weekly.closed[lastCompleteIdx] : null;
  const lastCompleteReopened = lastCompleteIdx !== null ? weekly.reopened[lastCompleteIdx] : null;
  const lastCompleteIncoming = lastCompleteIdx !== null ? weekly.incoming[lastCompleteIdx] : null;
  const lastCompleteReopenPct =
    lastCompleteClosed && lastCompleteClosed > 0 && lastCompleteReopened !== null
      ? Math.round((lastCompleteReopened / lastCompleteClosed) * 1000) / 10
      : null;
  const lastCompleteNet =
    lastCompleteIncoming != null && lastCompleteClosed !== null ? lastCompleteIncoming - lastCompleteClosed : null;
  const runningClosed = n > 0 ? weekly.closed[n - 1] : null;

  const build = useCallback(
    (th: ChartTheme): ChartOption => ({
      grid: { left: 8, right: 8, top: 16, bottom: 4, containLabel: true },
      tooltip: {
        trigger: "axis",
        axisPointer: { type: "shadow", shadowStyle: { color: th.hover } },
        formatter: (raw: unknown) => {
          const i = (raw as { dataIndex: number }[])[0]?.dataIndex ?? 0;
          const closed = weekly.closed[i];
          const reopened = weekly.reopened[i];
          const incoming = weekly.incoming[i];
          const running = i === n - 1 ? ` · ${t("running")}` : "";
          const rows = [`<b>${weekly.weeks[i]}</b> <span style="color:${th.ink3}">${weekly.spans[i]}${running}</span>`];
          if (hasIncoming) {
            rows.push(
              incoming == null
                ? `${t("incoming")}: <span style="color:${th.ink3}">${t("notAvailable")}</span>`
                : `${t("incoming")}: <b>${fmt(incoming)}</b>${closed == null ? "" : ` (${incoming - closed >= 0 ? "+" : ""}${fmt(incoming - closed)} ${t("vsClosed")})`}`,
            );
          }
          rows.push(
            `${t("closed")}: <b>${closed == null ? t("notAvailable") : fmt(closed)}</b>`,
            `${t("reopened")}: <b>${reopened == null ? t("notAvailable") : fmt(reopened)}</b>${closed && reopened != null ? ` (${fmt(Math.round((reopened / closed) * 1000) / 10)}\u00A0%)` : ""}`,
          );
          return rows.join("<br>");
        },
      },
      xAxis: {
        type: "category",
        data: weekly.weeks,
        axisLine: { lineStyle: { color: th.line } },
        axisTick: { show: false },
        axisLabel: { color: th.ink2, hideOverlap: true, rotate: n > 14 ? 45 : 0, margin: 10 },
      },
      yAxis: {
        type: "value",
        splitNumber: 4,
        splitLine: { lineStyle: { color: th.line } },
        axisLabel: { color: th.ink2, hideOverlap: true, formatter: (v: number) => fmt(v) },
      },
      series: series.map((s) => ({
        name: s.label,
        type: "bar" as const,
        barMaxWidth: 18,
        barGap: "15%",
        itemStyle: { color: s.color(th), borderRadius: [4, 4, 0, 0] },
        // "-" = no value (incoming outside the source's 30-day window), never a fake 0 bar
        data: weekly[s.key].map((v, i) => (v == null ? "-" : { value: v, itemStyle: i === n - 1 ? { opacity: 0.45 } : undefined })),
      })),
    }),
    [weekly, n, hasIncoming, series, t],
  );

  return (
    <div className="card">
      <div className="hm-card-head">
        <div className="hm-card-title-wrap">
          <h2 className="hm-card-title">{t("liveTitle")}</h2>
        </div>
        {!hasIncoming && (
          <div className="hm-card-meta">
            <span className="pill-tag">{t("inflowUnavailableChip")}</span>
          </div>
        )}
      </div>

      {n === 0 ? (
        <div className="hm-empty-box">
          <p>{t("empty")}</p>
          <div className="hm-empty-actions">
            <button type="button" className="btn small" onClick={() => askCockpit(t("emptyAsk"))}>
              {t("emptyAction")}
            </button>
          </div>
        </div>
      ) : (
        <>
          <div className="hm-sub">
            {keepUnits(
              hasIncoming
                ? t("subtitleWithIncoming", { scope: scopeLabel, running: weekly.weeks[n - 1] })
                : t("subtitleWithoutIncoming", { scope: scopeLabel, running: weekly.weeks[n - 1] }),
            )}
            {hasIncoming && firstIncoming ? ` ${keepUnits(t("incomingWindowNote", { week: firstIncoming }))}` : ""}
          </div>

          <div className="hm-summary-strip">
            {lastCompleteIdx !== null && lastCompleteClosed !== null && (
              <span className="hm-summary-item">
                {keepUnits(t("lastComplete", { week: weekly.weeks[lastCompleteIdx] }))}:
                <strong>{fmt(lastCompleteClosed)}</strong> {t("closed").toLowerCase()}
                {lastCompleteReopenPct !== null && (
                  <span>
                    · {t("reopenRate")} <strong>{fmt(lastCompleteReopenPct)}{"\u00A0"}%</strong>
                  </span>
                )}
              </span>
            )}
            {lastCompleteNet !== null && (
              <>
                <span className="hm-summary-sep" aria-hidden="true">·</span>
                <span className="hm-summary-item">
                  {t("netFlow")}:
                  <span className={`pill-tag ${lastCompleteNet > 0 ? "warn" : "good"}`}>
                    {`${lastCompleteNet > 0 ? "+" : lastCompleteNet < 0 ? "−" : "±"}${fmt(Math.abs(lastCompleteNet))}`}
                  </span>
                </span>
              </>
            )}
            {runningClosed !== null && (
              <>
                {lastCompleteIdx !== null && <span className="hm-summary-sep" aria-hidden="true">·</span>}
                <span className="hm-summary-item">
                  {keepUnits(t("runningWeek", { week: weekly.weeks[n - 1] }))}:
                  <strong>{fmt(runningClosed)}</strong> {t("closed").toLowerCase()}
                </span>
              </>
            )}
          </div>

          <div className="legend">
            {series.map((s) => (
              <span key={s.key}>
                <i style={{ background: `var(${s.cssVar})`, height: 8 }} />
                {s.label}
                {s.key === "incoming" && firstIncoming && (
                  <span className="legend-note"> {keepUnits(t("fromWeek", { week: firstIncoming }))}</span>
                )}
              </span>
            ))}
          </div>

          <EChart
            build={build}
            height={256}
            ariaLabel={t("chartAria", { from: weekly.weeks[0], to: weekly.weeks[n - 1] })}
          />
          <div className="src-note">{hasIncoming ? t("liveNote") : t("inflowUnavailableNote")}</div>
        </>
      )}
    </div>
  );
}
