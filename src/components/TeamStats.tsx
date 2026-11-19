"use client";

import { useCallback } from "react";
import { RANGE_LABEL, type Range } from "@/lib/ranges";
import type { MemberRow, TeamRow, TeamStats as Stats } from "@/lib/tidi/situation";
import { askCockpit } from "./askBus";
import { EChart, type ChartOption, type ChartTheme } from "./EChart";
import { fmt } from "./format";

const AVAILABILITY: Record<string, string> = { online: "online", paused: "Pause", offline: "offline" };

type Props = { stats: Stats; range: Range; scopeLabel: string; canSeePerPerson?: boolean };

/** "Teamstatistik": per person for a team selection, per TiDi team for "Alle Teams". */
export function TeamStats({ stats, range, scopeLabel, canSeePerPerson = true }: Props) {
  return (
    <div className="card" id="team">
      <h3>Teamstatistik · {RANGE_LABEL[range]}</h3>
      {stats.kind === "members" ? (
        canSeePerPerson ? (
          <Members rows={stats.rows[range]} scopeLabel={scopeLabel} />
        ) : (
          <p className="empty">
            Personenbezogene Auswertungen siehst du nicht – sie sind nur für Teamleads und höher. Von dir selbst werden
            Werte nur zusammengefasst angezeigt.
          </p>
        )
      ) : (
        <Teams rows={stats.rows[range]} range={range} />
      )}
    </div>
  );
}

function Members({ rows, scopeLabel }: { rows: MemberRow[]; scopeLabel: string }) {
  const showTeam = rows.some((r) => r.team);
  return (
    <>
      <div className="sub">
        {scopeLabel}, aktuelle Mitglieder. Beantwortet, Geschlossen und Reopen-Quote im gewählten Zeitraum; offene und wartende
        Tickets jetzt. Klick auf einen Namen fragt das Cockpit nach der Entwicklung.
      </div>
      <div className="tablewrap">
        <table>
          <thead>
            <tr>
              <th>Mitarbeiter</th>
              {showTeam && <th>Team</th>}
              <th>Status</th>
              <th>Offen jetzt</th>
              <th className="n">Wartend</th>
              <th className="n">Beantwortet</th>
              <th className="n">Geschlossen</th>
              <th className="n">Reopen</th>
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
                  {showTeam && <td>{m.team}</td>}
                  <td>
                    <span className={`avail ${m.availability}`}>{AVAILABILITY[m.availability] ?? m.availability}</span>
                  </td>
                  <td>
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
                  <td className="n">{fmt(m.waiting)}</td>
                  <td className="n">{fmt(m.answered)}</td>
                  <td className="n">{fmt(m.closed)}</td>
                  <td className="n">{m.reopenRatePct == null ? "–" : `${fmt(m.reopenRatePct)} %`}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {rows.length === 0 && <p className="empty">Keine Mitglieder gefunden.</p>}
    </>
  );
}

function Teams({ rows, range }: { rows: TeamRow[]; range: Range }) {
  const build = useCallback(
    (t: ChartTheme): ChartOption => ({
      grid: { left: 8, right: 56, top: 8, bottom: 4, containLabel: true },
      tooltip: {
        trigger: "axis",
        axisPointer: { type: "shadow", shadowStyle: { color: t.hover } },
        formatter: (raw: unknown) => {
          const r = rows[(raw as { dataIndex: number }[])[0]?.dataIndex ?? 0];
          return [
            `<b>${r.name}</b> <span style="color:${t.ink3}">${r.members} Mitglieder</span>`,
            `Geschlossen: <b>${fmt(r.closed)}</b>`,
            `Beantwortet: <b>${fmt(r.answered)}</b>`,
          ].join("<br>");
        },
      },
      xAxis: { type: "value", splitLine: { lineStyle: { color: t.line } }, axisLabel: { color: t.ink2, formatter: (v: number) => fmt(v) } },
      yAxis: {
        type: "category",
        inverse: true,
        data: rows.map((r) => `${r.name} (${r.members})`),
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: { color: t.ink2, fontSize: 12.5 },
      },
      series: [
        { key: "closed" as const, label: "Geschlossen", color: t.accent },
        { key: "answered" as const, label: "Beantwortet", color: t.lime },
      ].map((s) => ({
        name: s.label,
        type: "bar" as const,
        barMaxWidth: 12,
        barGap: "20%",
        itemStyle: { color: s.color, borderRadius: [0, 4, 4, 0] },
        label: { show: true, position: "right" as const, color: t.ink2, fontSize: 11.5, formatter: (p: unknown) => fmt((p as { value: number }).value) },
        data: rows.map((r) => r[s.key]),
      })),
    }),
    [rows],
  );

  return (
    <>
      <div className="sub">
        Alle TiDi-Teams im Vergleich ({RANGE_LABEL[range]}), in Klammern die Mitgliederzahl. Keine Daten zu einzelnen Personen. Die
        Teams bedienen teils dieselben Queues, deshalb nicht zusammenzählen.
      </div>
      <div className="legend">
        <span><i style={{ background: "var(--accent)", height: 8 }} />Geschlossen</span>
        <span><i style={{ background: "var(--lime)", height: 8 }} />Beantwortet</span>
      </div>
      <EChart build={build} height={Math.max(160, rows.length * 44)} ariaLabel={`Geschlossene und beantwortete Tickets je TiDi-Team, ${RANGE_LABEL[range]}`} />
    </>
  );
}
