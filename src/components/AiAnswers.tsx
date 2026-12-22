"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Range } from "@/lib/ranges";
import type { AiAnswerStats } from "@/lib/tidi/ai-answers";
import { EChart, type ChartOption, type ChartTheme } from "./EChart";
import { fmt } from "./format";

const RANGE_TEXT: Record<Range, string> = { day: "am letzten Werktag", "7d": "in den letzten 7 Tagen", "30d": "in den letzten 30 Tagen" };
const STACK_BELOW_PX = 480;

/** Share of all sent answers, e.g. "43 %" */
function share(n: number, total: number): string {
  return total ? `${fmt(Math.round((n / total) * 100))}\u00A0%` : "–";
}

type Props = { stats: AiAnswerStats; range: Range; teamLabel: string; note: string };

export function AiAnswers({ stats, range, teamLabel, note }: Props) {
  const cardRef = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(false);

  useEffect(() => {
    const el = cardRef.current;
    if (!el) return;
    const update = () => {
      const w = el.clientWidth;
      if (w > 0) setNarrow(w < STACK_BELOW_PX);
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const t = stats.totals[range];
  const pct = (n: number) => share(n, t.posts);

  const build = useCallback(
    (th: ChartTheme): ChartOption => {
      // Color rule: neutral baseline ("Versendet gesamt"), then outcomes ordered by
      // manual intervention along the brand series scale (series 1 -> 2 -> 3):
      // ready (0 edits) -> edited (slight adjustment) -> prompted (re-generated).
      // Prompted and edited overlap, so each is shown as share of all posts.
      const rows = [
        { label: "Versendet gesamt", value: t.posts, color: th.ink3, share: "", hint: "" },
        { label: "Wie generiert", value: t.ready, color: th.series[0], share: share(t.ready, t.posts), hint: "ohne Änderung übernommen" },
        { label: "Leicht angepasst", value: t.edited, color: th.series[1], share: share(t.edited, t.posts), hint: "vom Mitarbeiter vor dem Versand angepasst" },
        { label: "Neu promptiert", value: t.prompted, color: th.series[2], share: share(t.prompted, t.posts), hint: "Bot-Antwort mindestens einmal neu erzeugt" },
      ];
      const tooltip = {
        trigger: "item" as const,
        formatter: (raw: unknown) => {
          const i = (raw as { dataIndex: number }).dataIndex;
          const r = rows[i];
          return `<b>${r.label}</b>${r.hint ? ` <span style="color:${th.ink3}">${r.hint}</span>` : ""}<br>${fmt(r.value)} Antworten${r.share ? ` · ${r.share} aller versendeten` : ""}`;
        },
      };

      // Narrow tiles (< 480px): label above the bar on the left, value at the right end,
      // and the bar spans the full card width.
      if (narrow) {
        return {
          grid: { left: 2, right: 2, top: 18, bottom: 2, containLabel: false },
          tooltip,
          xAxis: { type: "value", show: false, max: Math.max(1, t.posts) },
          yAxis: [
            {
              type: "category",
              inverse: true,
              data: rows.map((r) => r.label),
              axisLine: { show: false },
              axisTick: { show: false },
              axisLabel: {
                inside: true,
                align: "left",
                verticalAlign: "bottom",
                padding: [0, 0, 12, 0],
                margin: 0,
                color: th.ink2,
                fontSize: 12.5,
              },
            },
            {
              type: "category",
              position: "right",
              inverse: true,
              data: rows.map((r) => (r.share ? `{b|${fmt(r.value)}} {m|${r.share}}` : `{b|${fmt(r.value)}}`)),
              axisLine: { show: false },
              axisTick: { show: false },
              axisLabel: {
                inside: true,
                align: "right",
                verticalAlign: "bottom",
                padding: [0, 0, 12, 0],
                margin: 0,
                fontSize: 12.5,
                rich: { b: { fontWeight: 700, color: th.ink }, m: { color: th.ink3 } },
              },
            },
          ],
          series: [
            {
              type: "bar",
              barWidth: 10,
              showBackground: true,
              backgroundStyle: { color: th.track, borderRadius: 5 },
              itemStyle: { borderRadius: 5 },
              data: rows.map((r) => ({ value: r.value, itemStyle: { color: r.color } })),
              label: { show: false },
            },
          ],
        };
      }

      return {
        grid: { left: 4, right: 104, top: 4, bottom: 4, containLabel: true },
        tooltip,
        xAxis: { type: "value", show: false, max: Math.max(1, t.posts) },
        yAxis: {
          type: "category",
          inverse: true,
          data: rows.map((r) => r.label),
          axisLine: { show: false },
          axisTick: { show: false },
          axisLabel: { color: th.ink2, fontSize: 12.5 },
        },
        series: [
          {
            type: "bar",
            barWidth: 14,
            showBackground: true,
            backgroundStyle: { color: th.track, borderRadius: 7 },
            itemStyle: { borderRadius: 7 },
            data: rows.map((r) => ({ value: r.value, itemStyle: { color: r.color } })),
            label: {
              show: true,
              position: "right",
              distance: 10,
              color: th.ink,
              fontSize: 12.5,
              formatter: (p: unknown) => {
                const r = rows[(p as { dataIndex: number }).dataIndex];
                return r.share ? `{b|${fmt(r.value)}} {m|${r.share}}` : `{b|${fmt(r.value)}}`;
              },
              rich: { b: { fontWeight: 700, color: th.ink }, m: { color: th.ink3 } },
            },
          },
        ],
      };
    },
    [t, narrow],
  );

  return (
    <div className="card" ref={cardRef}>
      <h3>KI-Antworten</h3>
      <div className="sub">
        {fmt(t.posts)} KI-Antworten {RANGE_TEXT[range]} nach Jira versendet ({teamLabel}), {pct(t.ready)} davon so übernommen, wie
        der Bot sie generiert hat. Eine Antwort kann neu promptiert und danach noch leicht angepasst worden sein, deshalb ergeben
        die Anteile zusammen mehr als 100{"\u00A0"}%.
      </div>
      <EChart
        build={build}
        height={220}
        ariaLabel={`KI-Antworten ${RANGE_TEXT[range]}: ${t.posts} versendet, ${t.ready} wie generiert übernommen, ${t.edited} leicht angepasst, ${t.prompted} neu promptiert`}
      />
      <div className="src-note">{note}</div>
    </div>
  );
}
