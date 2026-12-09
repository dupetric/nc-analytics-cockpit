"use client";

import { useCallback, Children } from "react";
import { Actions } from "@/components/Actions";
import { EChart, type ChartOption, type ChartTheme } from "@/components/EChart";
import { FlowChart } from "@/components/FlowChart";
import { Kpis } from "@/components/Kpis";
import { TeamTable } from "@/components/TeamTable";
import { barData } from "@/components/bars";
import { fmt, keepUnits } from "@/components/format";
import type { Kpi, QueueLoad } from "@/lib/report/schema";
import { TEAM_LABEL } from "@/lib/teams";
import { useReportData } from "./context";

/**
 * Allowlisted widgets for MDX reports. Every prop an author can pass is a typed string
 * or number literal only – JavaScript expressions are stripped by the MDX compiler
 * (blockJS), so a report can never run code, only render these components.
 */

function SnapshotMissing({ what }: { what: string }) {
  const data = useReportData();
  return (
    <div className="card">
      <h3>{what}</h3>
      <p className="empty">
        Für {data ? TEAM_LABEL[data.team] : "das Team"} ist noch kein Report vorhanden. Er entsteht automatisch über den geplanten Job.
      </p>
    </div>
  );
}

const HORIZONS = ["day", "7d", "30d"] as const;
type Horizon = (typeof HORIZONS)[number];

/** Row of the four current KPI cards, e.g. <KpiBand horizon="7d" /> */
export function KpiBand({ horizon = "day" }: { horizon?: string }) {
  const data = useReportData();
  const h: Horizon = HORIZONS.includes(horizon as Horizon) ? (horizon as Horizon) : "day";
  const kpis: Kpi[] = data?.snapshot ? data.snapshot.kpis[h] : [];
  if (!kpis.length) return <SnapshotMissing what="Kennzahlen" />;
  return <Kpis kpis={kpis} />;
}

export function Handlungsbedarf() {
  const data = useReportData();
  if (!data?.snapshot) return <SnapshotMissing what="Handlungsbedarf" />;
  return <Actions actions={data.snapshot.actions} />;
}

export function Ticketfluss() {
  const data = useReportData();
  if (!data?.snapshot) return <SnapshotMissing what="Ticketfluss" />;
  return <FlowChart flow={data.snapshot.flow} />;
}

export function OpenByQueueTable() {
  const data = useReportData();
  const queues: QueueLoad[] = data?.snapshot?.openByQueue ?? [];
  if (!queues.length) return <SnapshotMissing what="Offene Tickets nach Queue" />;
  return (
    <div className="card">
      <h3>Offene Tickets nach Queue</h3>
      <div className="sub">Bestand und Alter – wo der Rückstau tatsächlich liegt</div>
      <div className="tablewrap">
        <table>
          <thead>
            <tr>
              <th>Queue</th>
              <th className="n">Offen</th>
              <th className="n">&lt;{"\u00A0"}24{"\u00A0"}h</th>
              <th className="n">24–48{"\u00A0"}h</th>
              <th className="n">&gt;{"\u00A0"}48{"\u00A0"}h</th>
            </tr>
          </thead>
          <tbody>
            {queues.map((q) => (
              <tr key={q.name}>
                <td>{q.name}</td>
                <td className="n">
                  <b>{fmt(q.open)}</b>
                </td>
                <td className="n">{fmt(q.under24h)}</td>
                <td className="n">{fmt(q.from24to48h)}</td>
                <td className="n">{fmt(q.over48h)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function MembersTable() {
  const data = useReportData();
  if (!data?.snapshot) return <SnapshotMissing what="Teamstatistik" />;
  return <TeamTable members={data.snapshot.members} median={data.snapshot.medianWorklogs} />;
}

const STATUS = ["ok", "warn", "bad", "neutral"] as const;

/** One KPI card with hand-written values (`value` is a string on purpose). */
export function Stat({ label, value, suffix, hint, status = "neutral" }: { label: string; value?: string; suffix?: string; hint?: string; status?: string }) {
  const n = Number((value ?? "").trim().replace(",", "."));
  return (
    <div className={`kpi ${STATUS.includes(status as (typeof STATUS)[number]) ? status : "neutral"}`}>
      <div className="l">{keepUnits(label)}</div>
      <div className="v">
        {Number.isFinite(n) ? fmt(n) : "–"}
        {suffix && <em>{"\u00A0"}{keepUnits(suffix)}</em>}
      </div>
      {hint && <div className="t">{keepUnits(hint)}</div>}
    </div>
  );
}

/** Grid for several <Stat> cards: <StatGrid><Stat …/><Stat …/></StatGrid> */
export function StatGrid({ children }: { children: React.ReactNode }) {
  const n = Math.min(Math.max(Children.count(children), 1), 5);
  return <div className="kpis" style={{ "--kpi-cols": n } as React.CSSProperties}>{children}</div>;
}

const CALLOUT_TYPES = ["info", "good", "warn", "bad"] as const;

/** Callout box; children are markdown. type = info | good | warn | bad */
export function Callout({ type = "info", title, children }: { type?: string; title?: string; children?: React.ReactNode }) {
  const t = CALLOUT_TYPES.includes(type as (typeof CALLOUT_TYPES)[number]) ? type : "info";
  return (
    <aside className={`callout ${t}`} role="note">
      {title && <b>{title}</b>}
      <div>{children}</div>
    </aside>
  );
}

const CHART_TYPES = ["bar", "line"] as const;

function toNumbers(values?: string): (number | null)[] {
  if (!values) return [];
  return values.split(",").map((raw) => {
    const s = raw.trim();
    if (s === "") return null;
    const n = Number(s.replace(",", "."));
    return Number.isFinite(n) ? n : null;
  });
}

function toLabels(categories?: string): string[] {
  return (categories ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}

/**
 * Simple, safe ECharts from literal data: <Chart type="bar" categories="…" values="…" />.
 * Only our own numbers and labels ever reach the tooltip or axis – no raw options.
 */
export function Chart({
  type = "bar",
  name = "Wert",
  categories,
  values,
  height = "260",
  ariaLabel,
}: {
  type?: string;
  name?: string;
  categories?: string;
  values?: string;
  height?: string;
  ariaLabel?: string;
}) {
  const labels = toLabels(categories);
  const data = toNumbers(values);
  const kind = CHART_TYPES.includes(type as (typeof CHART_TYPES)[number]) ? type : "bar";
  // MDX hands every attribute over as a string (JSX expressions are stripped).
  const h = /^\d+$/.test(height.trim()) ? Number(height) : 260;

  const build = useCallback(
    (t: ChartTheme): ChartOption => {
      const inner = {
        grid: { left: 8, right: 16, top: 26, bottom: 4, containLabel: true },
        tooltip: {
          trigger: "axis",
          axisPointer: { type: "line", lineStyle: { color: t.ink3, type: "dashed" } },
          formatter: (raw: unknown) => {
            const p = (raw as { dataIndex: number; value?: number | null }[])[0];
            const i = p?.dataIndex ?? 0;
            const v = data[i];
            return `<b>${labels[i] ?? ""}</b><br>${name}: <b>${v === null ? "–" : fmt(v)}</b>`;
          },
        },
        xAxis: {
          type: "category",
          data: labels,
          axisLine: { lineStyle: { color: t.line } },
          axisTick: { show: false },
          axisLabel: { color: t.ink2, hideOverlap: true, margin: 12 },
        },
        yAxis: {
          type: "value",
          splitLine: { lineStyle: { color: t.line } },
          axisLabel: { color: t.ink2, hideOverlap: true, formatter: (v: number) => fmt(v) },
        },
        series:
          kind === "bar"
            ? [{ type: "bar", data: barData(data, false), itemStyle: { color: t.series[0] }, barMaxWidth: 34 }]
            : [
                {
                  type: "line",
                  data,
                  color: t.series[0],
                  lineStyle: { width: 2.2 },
                  symbol: "circle",
                  symbolSize: 6,
                  areaStyle: { color: t.series[0], opacity: 0.08 },
                },
              ],
      };
      return inner as ChartOption;
    },
    [kind, name, labels, data],
  );

  return (
    <div className="card" style={{ marginTop: 14 }}>
      <EChart build={build} height={h} ariaLabel={ariaLabel ?? `${name} – ${labels.join(", ")}`} />
    </div>
  );
}
