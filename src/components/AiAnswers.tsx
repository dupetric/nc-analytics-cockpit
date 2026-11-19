"use client";

import { useCallback } from "react";
import type { Range } from "@/lib/ranges";
import type { AiAnswerStats } from "@/lib/tidi/ai-answers";
import { EChart, type ChartOption, type ChartTheme } from "./EChart";
import { fmt } from "./format";

const RANGE_TEXT: Record<Range, string> = { day: "am letzten Werktag", "7d": "in den letzten 7 Tagen", "30d": "in den letzten 30 Tagen" };

/** Share of all sent answers, e.g. "43 %" */
function share(n: number, total: number): string {
  return total ? `${fmt(Math.round((n / total) * 100))} %` : "–";
}

type Props = { stats: AiAnswerStats; range: Range; teamLabel: string; note: string };

export function AiAnswers({ stats, range, teamLabel, note }: Props) {
  const t = stats.totals[range];
  const pct = (n: number) => share(n, t.posts);

  const build = useCallback(
    (th: ChartTheme): ChartOption => {
      // Top to bottom; prompted and edited overlap, so each is shown as share of all posts.
      // TiDi meaning: ready = taken over exactly as generated, prompted = the agent had the bot
      // generate it again (promptCount), edited = the agent adjusted it slightly before sending.
      const rows = [
        { label: "Versendet gesamt", value: t.posts, color: th.ink3, share: "", hint: "" },
        { label: "Wie generiert", value: t.ready, color: th.good, share: share(t.ready, t.posts), hint: "ohne Änderung übernommen" },
        { label: "Neu promptiert", value: t.prompted, color: th.accent2, share: share(t.prompted, t.posts), hint: "Bot-Antwort mindestens einmal neu erzeugt" },
        { label: "Leicht angepasst", value: t.edited, color: th.warn, share: share(t.edited, t.posts), hint: "vom Mitarbeiter vor dem Versand angepasst" },
      ];
      return {
        grid: { left: 4, right: 96, top: 4, bottom: 4, containLabel: true },
        tooltip: {
          trigger: "item",
          formatter: (raw: unknown) => {
            const i = (raw as { dataIndex: number }).dataIndex;
            const r = rows[i];
            return `<b>${r.label}</b>${r.hint ? ` <span style="color:${th.ink3}">${r.hint}</span>` : ""}<br>${fmt(r.value)} Antworten${r.share ? ` · ${r.share} aller versendeten` : ""}`;
          },
        },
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
    [t],
  );

  return (
    <div className="card">
      <h3>KI-Antworten</h3>
      <div className="sub">
        {fmt(t.posts)} KI-Antworten {RANGE_TEXT[range]} nach Jira versendet ({teamLabel}), {pct(t.ready)} davon so übernommen, wie
        der Bot sie generiert hat. Eine Antwort kann neu promptiert und danach noch leicht angepasst worden sein, deshalb ergeben
        die Anteile zusammen mehr als 100 %.
      </div>
      <EChart
        build={build}
        height={150}
        ariaLabel={`KI-Antworten ${RANGE_TEXT[range]}: ${t.posts} versendet, ${t.ready} wie generiert übernommen, ${t.prompted} neu promptiert, ${t.edited} leicht angepasst`}
      />
      <div className="src-note">{note}</div>
    </div>
  );
}
