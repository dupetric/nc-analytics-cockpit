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

export function TeamTable({ members, median }: { members: Member[]; median: number }) {
  const scale = Math.max(median * 1.35, ...members.map((m) => m.worklogsPerDay));
  const maxOpen = Math.max(1, ...members.flatMap((m) => m.openAssigned));
  const pct = (v: number) => `${Math.min(100, (v / scale) * 100)}%`;

  return (
    <div className="card" id="team">
      <h3>Teamstatistik – letzte 30 Werktage (Beispieldaten)</h3>
      <div className="sub">
        Aktuell zugewiesene offene Tickets (letzte 5 Tage), Quantität als Worklogs pro Anwesenheitstag (Markierung = Team-Median{" "}
        {fmt(median)}), Qualität als Wiedereröffnungsquote. Klick auf einen Namen fragt das Cockpit nach der Entwicklung.
      </div>
      <div className="tablewrap">
        <table>
          <thead>
            <tr>
              <th>Mitarbeiter</th>
              <th>Zugewiesen offen</th>
              <th className="n">Worklogs/Tag</th>
              <th>vs. Median</th>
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
                  <td>
                    <div className={m.overloaded ? "load high" : "load"} title={m.openAssigned.join(" · ")}>
                      {m.openAssigned.map((v, i) => (
                        <b key={i} style={{ height: `${Math.max(8, (v / maxOpen) * 100)}%` }} />
                      ))}
                    </div>
                  </td>
                  <td className="n">{fmt(m.worklogsPerDay)}</td>
                  <td>
                    <div className={m.worklogsPerDay < median * 0.85 ? "bar low" : "bar"}>
                      <b style={{ width: pct(m.worklogsPerDay) }} />
                      <span className="median" style={{ left: pct(median) }} />
                    </div>
                  </td>
                  <td className="n">{fmt(m.reopenRate)} %</td>
                  <td>{a.tag ? <span className={`tag ${a.tag}`}>{a.text}</span> : a.text}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
