"use client";

import { useCallback, useState } from "react";
import { format } from "echarts/core";
import { useTranslations } from "next-intl";
import type { Range } from "@/lib/ranges";
import type { MemberRow, TeamRow, TeamStats as Stats } from "@/lib/tidi/situation";
import { askCockpit } from "./askBus";
import { EChart, type ChartOption, type ChartTheme } from "./EChart";
import { fmt } from "./format";

type Props = { stats: Stats; range: Range; scopeLabel: string; canSeePerPerson?: boolean };

const KNOWN_AVAIL = new Set(["online", "paused", "offline"]);

/** "Team & capacity": per person for a team selection (when allowed), per team for "All teams". */
export function TeamStats({ stats, range, scopeLabel, canSeePerPerson = true }: Props) {
  const trl = useTranslations("dashboard.teamStats");
  const tRange = useTranslations("dashboard.range");
  const rangeLabel = tRange(range);

  return (
    <div className="card">
      <div className="hm-card-head">
        <div className="hm-card-title-wrap">
          <h2 className="hm-card-title">
            {trl("title")} · {rangeLabel}
          </h2>
        </div>
        {stats.kind === "members" && canSeePerPerson && (
          <div className="hm-card-meta">
            <span className="pill-tag">{trl("membersCount", { n: stats.rows[range].length })}</span>
          </div>
        )}
        {stats.kind === "teams" && (
          <div className="hm-card-meta">
            <span className="pill-tag">{trl("teamsCount", { n: stats.rows[range].length })}</span>
          </div>
        )}
      </div>

      {stats.kind === "members" ? (
        canSeePerPerson ? (
          <Members rows={stats.rows[range]} scopeLabel={scopeLabel} />
        ) : (
          <p className="empty">{trl("noPerPerson")}</p>
        )
      ) : (
        <Teams rows={stats.rows[range]} rangeLabel={rangeLabel} />
      )}
    </div>
  );
}

function Members({ rows, scopeLabel }: { rows: MemberRow[]; scopeLabel: string }) {
  const t = useTranslations("dashboard.teamStats");
  const showTeam = rows.some((r) => r.team);
  const [focus, setFocus] = useState<"everyone" | "atCapacity" | "roomNow">("everyone");

  const online = rows.filter((r) => r.availability === "online").length;
  const paused = rows.filter((r) => r.availability === "paused").length;
  const offline = rows.filter((r) => r.availability === "offline").length;
  const totalOpen = rows.reduce((acc, r) => acc + (r.capacityUsed ?? r.open), 0);
  const totalMax = rows.reduce((acc, r) => acc + r.maxActive, 0);
  const totalWaiting = rows.reduce((acc, r) => acc + r.waiting, 0);
  const full = (r: MemberRow) => r.maxActive > 0 && (r.capacityUsed ?? r.open) >= r.maxActive;
  const room = (r: MemberRow) => r.availability === "online" && r.maxActive > 0 && !full(r);
  const atLimit = rows.filter(full).length;
  const subset = focus === "everyone" ? rows : rows.filter(focus === "atCapacity" ? full : room);

  return (
    <>
      <div className="hm-sub">
        {scopeLabel}: {t("membersHint")}
      </div>

      {rows.length > 0 && (
        <div className="hm-summary-strip">
          <span className="hm-summary-item">
            <span className="avail online">{t("onlineOf", { online, total: rows.length })}</span>
            {paused > 0 && <span>· {t("pausedCount", { n: paused })}</span>}
            {offline > 0 && <span>· {t("offlineCount", { n: offline })}</span>}
          </span>
          {totalMax > 0 && (
            <>
              <span className="hm-summary-sep" aria-hidden="true">·</span>
              <span className="hm-summary-item">
                {t("activeLoad", { open: fmt(totalOpen), max: fmt(totalMax) })}
              </span>
            </>
          )}
          {atLimit > 0 && (
            <>
              <span className="hm-summary-sep" aria-hidden="true">·</span>
              <span className="pill-tag warn">{t("atLimit", { n: atLimit })}</span>
            </>
          )}
          <span className="hm-summary-sep" aria-hidden="true">·</span>
          <span className="hm-summary-item">{t("waitingTotal", { n: fmt(totalWaiting) })}</span>
        </div>
      )}

      {rows.length > 0 && <div className="hm-qt-pills" role="group" aria-label={t("capacityFilter")}>
        {(["everyone", "atCapacity", "roomNow"] as const).map(key => (
          <button type="button" className="hm-qt-chip" key={key} aria-pressed={focus === key} onClick={() => setFocus(key)}>
            {t(key, { n: key === "everyone" ? rows.length : key === "atCapacity" ? atLimit : rows.filter(room).length })}
          </button>
        ))}
      </div>}
      {rows.length === 0 ? (
        <p className="empty">{t("empty")}</p>
      ) : !subset.length ? (
        <p className="empty" role="status">{t("noCapacityMatches")}</p>
      ) : (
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
              {subset.map((m) => {
                const used = m.capacityUsed ?? m.open;
                const full = m.maxActive > 0 && used >= m.maxActive;
                const availText = KNOWN_AVAIL.has(m.availability)
                  ? t(`status.${m.availability as "online" | "paused" | "offline"}`)
                  : m.availability;
                return (
                  <tr key={`${m.team ?? ""}-${m.name}`}>
                    <td className="name">
                      <button type="button" onClick={() => askCockpit(t("askMember", { name: m.name }))}>
                        {m.name}
                      </button>
                    </td>
                    {showTeam && <td data-label={t("column.team")}>{m.team}</td>}
                    <td className="home-status" data-label={t("column.status")}>
                      <span className={`avail ${m.availability}`}>{availText}</span>
                    </td>
                    <td className="home-wide" data-label={t("column.open")}>
                      <div className="loadcell" title={t("loadTitle", { open: used, max: m.maxActive })}>
                        <div className={full ? "bar low" : "bar"}>
                          <b style={{ width: `${m.maxActive ? Math.min(100, (used / m.maxActive) * 100) : 0}%` }} />
                        </div>
                        <span>
                          {fmt(used)}
                          <em> / {fmt(m.maxActive)}</em>
                        </span>
                      </div>
                    </td>
                    <td className="n" data-label={t("column.waiting")}>{fmt(m.waiting)}</td>
                    <td className="n" data-label={t("column.answered")}>{fmt(m.answered)}</td>
                    <td className="n" data-label={t("column.closed")}>{fmt(m.closed)}</td>
                    <td className="n" data-label={t("column.reopen")}>
                      {m.reopenRatePct == null ? "–" : `${fmt(m.reopenRatePct)}\u00A0%`}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

function Teams({ rows, rangeLabel }: { rows: TeamRow[]; rangeLabel: string }) {
  const t = useTranslations("dashboard.teamStats");

  const build = useCallback(
    (th: ChartTheme): ChartOption => ({
      grid: { left: 8, right: 56, top: 8, bottom: 4, containLabel: true },
      tooltip: {
        trigger: "axis",
        axisPointer: { type: "shadow", shadowStyle: { color: th.hover } },
        formatter: (raw: unknown) => {
          const r = rows[(raw as { dataIndex: number }[])[0]?.dataIndex ?? 0];
          if (!r) return "";
          return [
            `<b>${format.encodeHTML(r.name)}</b> <span style="color:${th.ink3}">${t("membersCount", { n: r.members })}</span>`,
            `${t("column.closed")}: <b>${fmt(r.closed)}</b>`,
            `${t("column.answered")}: <b>${fmt(r.answered)}</b>`,
          ].join("<br>");
        },
      },
      xAxis: {
        type: "value",
        splitLine: { lineStyle: { color: th.line } },
        axisLabel: { color: th.ink2, hideOverlap: true, formatter: (v: number) => fmt(v) },
      },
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
        label: {
          show: true,
          position: "right" as const,
          color: th.ink2,
          fontSize: 11.5,
          formatter: (p: unknown) => fmt((p as { value: number }).value),
        },
        labelLayout: { hideOverlap: true },
        data: rows.map((r) => r[s.key]),
      })),
    }),
    [rows, t],
  );

  return (
    <>
      <div className="hm-sub">{t("teamsHint")}</div>
      {rows.length === 0 ? (
        <p className="empty">{t("teamsEmpty")}</p>
      ) : (
        <>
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
          <EChart
            build={build}
            height={Math.max(200, rows.length * 42)}
            ariaLabel={t("teamsChartAria", { range: rangeLabel })}
          />
        </>
      )}
    </>
  );
}
