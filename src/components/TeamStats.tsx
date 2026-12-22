"use client";

import { useCallback } from "react";
import { useTranslations } from "next-intl";
import { RANGE_LABEL, type Range } from "@/lib/ranges";
import type { MemberRow, TeamRow, TeamStats as Stats } from "@/lib/tidi/situation";
import { askCockpit } from "./askBus";
import { EChart, type ChartOption, type ChartTheme } from "./EChart";
import { fmt } from "./format";

type Props = { stats: Stats; range: Range; scopeLabel: string; canSeePerPerson?: boolean };

/** "Teamstatistik": per person for a team selection, per TiDi team for "Alle Teams". */
export function TeamStats({ stats, range, scopeLabel, canSeePerPerson = true }: Props) {
  const trl = useTranslations("dashboard.teamStats");
  return (
    <div className="card" id="team">
      <h3>
        {trl("title")} · {RANGE_LABEL[range]}
      </h3>
      {stats.kind === "members" ? (
        canSeePerPerson ? (
          <Members rows={stats.rows[range]} scopeLabel={scopeLabel} translate={trl} />
        ) : (
          <p className="empty">{trl("noPerPerson")}</p>
        )
      ) : (
        <Teams rows={stats.rows[range]} range={range} translate={trl} />
      )}
    </div>
  );
}

function Members({ rows, scopeLabel, translate: t }: { rows: MemberRow[]; scopeLabel: string; translate: (k: string) => string }) {
  const showTeam = rows.some((r) => r.team);
  return (
    <>
      <div className="sub">
        {scopeLabel}: {t("membersHint")}
      </div>
      <div className="tablewrap">
        <table className="home-table">
          <thead>
            <tr>
              <th>{t("column.member")}</th>
              {showTeam && <th>{t("column.team")}</th>}
              <th>{t("column.status")}</th>
              <th>{t("column.open")}</th>
              <th className="n">{t("column.waiting")}</th>
              <th className="n">{t("column.answered")}</th>
              <th className="n">{t("column.closed")}</th>
              <th className="n">{t("column.reopen")}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((m) => {
              const full = m.maxActive > 0 && m.open >= m.maxActive;
              return (
                <tr key={`${m.team ?? ""}${m.name}`}>
                  <td className="name">
                    <button type="button" onClick={() => askCockpit(`Wie hat sich ${m.name} in den letzten Wochen entwickelt?`)}>
                      {m.name}
                    </button>
                  </td>
                  {showTeam && <td data-label={t("column.team")}>{m.team}</td>}
                  <td className="home-status" data-label={t("column.status")}>
                    <span className={`avail ${m.availability}`}>{t(`status.${m.availability}`) ?? m.availability}</span>
                  </td>
                  <td className="home-wide" data-label={t("column.open")}>
                    <div className="loadcell" title={`${m.open} von maximal ${m.maxActive} aktiven Tickets`}>
                      <div className={full ? "bar low" : "bar"}>
                        <b style={{ width: `${m.maxActive ? Math.min(100, (m.open / m.maxActive) * 100) : 0}%` }} />
                      </div>
                      <span>
                        {m.open}
                        <em> / {m.maxActive}</em>
                      </span>
                    </div>
                  </td>
                  <td className="n" data-label={t("column.waiting")}>{fmt(m.waiting)}</td>
                  <td className="n" data-label={t("column.answered")}>{fmt(m.answered)}</td>
                  <td className="n" data-label={t("column.closed")}>{fmt(m.closed)}</td>
                  <td className="n" data-label={t("column.reopen")}>{m.reopenRatePct == null ? "–" : `${fmt(m.reopenRatePct)}\u00A0%`}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {rows.length === 0 && <p className="empty">{t("empty")}</p>}
    </>
  );
}

function Teams({ rows, range, translate: t }: { rows: TeamRow[]; range: Range; translate: (k: string) => string }) {
  const build = useCallback(
    (th: ChartTheme): ChartOption => ({
      grid: { left: 8, right: 56, top: 8, bottom: 4, containLabel: true },
      tooltip: {
        trigger: "axis",
        axisPointer: { type: "shadow", shadowStyle: { color: th.hover } },
        formatter: (raw: unknown) => {
          const r = rows[(raw as { dataIndex: number }[])[0]?.dataIndex ?? 0];
          return [
            `<b>${r.name}</b> <span style="color:${th.ink3}">${r.members} ${t("column.member").toLowerCase()}</span>`,
            `${t("column.closed")}: <b>${fmt(r.closed)}</b>`,
            `${t("column.answered")}: <b>${fmt(r.answered)}</b>`,
          ].join("<br>");
        },
      },
      xAxis: { type: "value", splitLine: { lineStyle: { color: th.line } }, axisLabel: { color: th.ink2, hideOverlap: true, formatter: (v: number) => fmt(v) } },
      yAxis: {
        type: "category",
        inverse: true,
        data: rows.map((r) => `${r.name} (${r.members})`),
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: { color: th.ink2, fontSize: 12.5, hideOverlap: true },
      },
      series: [
        { key: "closed" as const, label: t("column.closed"), color: th.series[0] },
        { key: "answered" as const, label: t("column.answered"), color: th.series[1] },
      ].map((s) => ({
        name: s.label,
        type: "bar" as const,
        barMaxWidth: 12,
        barGap: "20%",
        itemStyle: { color: s.color, borderRadius: [0, 4, 4, 0] },
        label: { show: true, position: "right" as const, color: th.ink2, fontSize: 11.5, formatter: (p: unknown) => fmt((p as { value: number }).value) },
        labelLayout: { hideOverlap: true },
        data: rows.map((r) => r[s.key]),
      })),
    }),
    [rows, t],
  );

  return (
    <>
      <div className="sub">{t("teamsHint")}</div>
      <div className="legend">
        <span>
          <i style={{ background: "var(--chart-1)", height: 8 }} />
          {t("column.closed")}
        </span>
        <span>
          <i style={{ background: "var(--chart-2)", height: 8 }} />
          {t("column.answered")}
        </span>
      </div>
      <EChart build={build} height={Math.max(220, rows.length * 44)} ariaLabel={`${t("column.closed")} und ${t("column.answered")} je Team, ${RANGE_LABEL[range]}`} />
    </>
  );
}
