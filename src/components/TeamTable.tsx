"use client";

import type { Member } from "@/lib/report/schema";
import { askCockpit } from "./askBus";
import { fmt } from "./format";

const ASSESSMENT: Record<Member["assessment"], { text: string; tag?: "good" | "warn" | "bad" }> = {
  strong: { text: "stark", tag: "good" },
  ok: { text: "im Rahmen" },
  overloaded: { text: "überlastet", tag: "warn" },
  below_median: { text: "unter Median", tag: "warn" },
  check_quality: { text: "Qualität prüfen", tag: "bad" },
  talk: { text: "Gespräch empfohlen", tag: "bad" },
};

/** Difference to the median with its sign: "+2,5" / "−3,2" / "±0". */
function diff(d: number): string {
  const r = Math.round(d * 10) / 10;
  return r === 0 ? "±0" : `${r > 0 ? "+" : "−"}${fmt(Math.abs(r))}`;
}

export function TeamTable({ members, median }: { members: Member[]; median: number }) {
  const scale = Math.max(median * 1.35, ...members.map((m) => m.worklogsPerDay));
  const maxOpen = Math.max(1, ...members.flatMap((m) => m.openAssigned));
  const pct = (v: number) => `${Math.min(100, (v / scale) * 100)}%`;

  return (
    <div className="card" id="team">
      <h3>Teamstatistik – letzte 30 Werktage (Beispieldaten)</h3>
      <div className="sub">
        Pro Person: offene Tickets, die ihr heute zugewiesen sind (daneben der Verlauf der letzten 5 Tage), Worklogs pro
        Anwesenheitstag im Vergleich zum Team-Median von {fmt(median)} (senkrechter Strich) und die Wiedereröffnungsquote. Klick auf
        einen Namen fragt das Cockpit nach der Entwicklung.
      </div>
      <div className="tablewrap">
        <table className="home-table">
          <thead>
            <tr>
              <th>Mitarbeiter</th>
              <th>Offen zugewiesen</th>
              <th className="n">Worklogs/Tag</th>
              <th>Abweichung vom Median</th>
              <th className="n">Reopen</th>
              <th>Einschätzung</th>
            </tr>
          </thead>
          <tbody>
            {members.map((m) => {
              const a = ASSESSMENT[m.assessment];
              return (
                <tr key={m.name}>
                  <td className="name">
                    <button type="button" onClick={() => askCockpit(`Wie hat sich ${m.name} in den letzten 30 Werktagen entwickelt?`)}>
                      {m.name}
                    </button>
                  </td>
                  <td data-label="Offen zugewiesen">
                    {/* today as a number, the last 5 days as a small trend next to it */}
                    <div className="opencell" title={`Letzte 5 Tage: ${m.openAssigned.join(" · ")}`}>
                      <b className={m.overloaded ? "high" : undefined}>{m.openAssigned[m.openAssigned.length - 1] ?? "–"}</b>
                      <div className={m.overloaded ? "load high" : "load"} aria-hidden="true">
                        {m.openAssigned.map((v, i) => (
                          <b key={i} style={{ height: `${Math.max(8, (v / maxOpen) * 100)}%` }} />
                        ))}
                      </div>
                    </div>
                  </td>
                  <td className="n" data-label="Worklogs/Tag">{fmt(m.worklogsPerDay)}</td>
                  <td className="home-wide" data-label="Abweichung vom Median">
                    <div className="loadcell">
                      <div className={m.worklogsPerDay < median * 0.85 ? "bar low" : "bar"}>
                        <b style={{ width: pct(m.worklogsPerDay) }} />
                        <span className="median" style={{ left: pct(median) }} />
                      </div>
                      <span className="delta">{diff(m.worklogsPerDay - median)}</span>
                    </div>
                  </td>
                  <td className="n" data-label="Reopen">{fmt(m.reopenRate)}{"\u00A0"}%</td>
                  <td className="home-status" data-label="Einschätzung">{a.tag ? <span className={`tag ${a.tag}`}>{a.text}</span> : a.text}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
