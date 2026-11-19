"use client";

import { useEffect, useState } from "react";
import type { OverviewStats } from "@/app/api/admin/stats/route";

function fmtBytes(b: number): string {
  if (!Number.isFinite(b) || b <= 0) return "–";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = b;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toLocaleString("de-DE", { maximumFractionDigits: 1 })} ${units[i]}`;
}

const depText: Record<string, { level: string; label: string }> = {
  ok: { level: "ok", label: "OK" },
  disabled: { level: "muted", label: "nicht konfiguriert" },
  down: { level: "danger", label: "nicht erreichbar" },
};

function depState(enabled: boolean | undefined, healthy: boolean | undefined) {
  if (enabled === false || enabled === undefined) return depText.disabled;
  return healthy === false ? depText.down : depText.ok;
}

export function OverviewSection() {
  const [stats, setStats] = useState<OverviewStats | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/admin/stats")
      .then((r) => r.json())
      .then((d) => {
        if (cancelled) return;
        if (d?.error) setError(d.error);
        else setStats(d as OverviewStats);
      })
      .catch((e) => !cancelled && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      cancelled = true;
    };
  }, []);

  if (error) {
    return (
      <section className="settings-section">
        <p className="error-text">{error}</p>
      </section>
    );
  }
  if (!stats) {
    return (
      <section className="settings-section">
        <p className="empty-text">Lädt…</p>
      </section>
    );
  }

  const { counts, system, deps, versions, messages } = stats;

  const statCards = [
    { label: "Benutzer", value: `${counts.usersActive.toLocaleString("de-DE")} / ${counts.usersTotal.toLocaleString("de-DE")}` },
    { label: "Teams", value: counts.teams.toLocaleString("de-DE") },
    { label: "Snapshots", value: counts.snapshots.toLocaleString("de-DE") },
    { label: "Datenquellen", value: counts.dataSources.toLocaleString("de-DE") },
    { label: "Report-Läufe", value: counts.reportRuns.toLocaleString("de-DE") },
  ];

  const db = depState(deps.db.enabled, deps.db.healthy);
  const tidi = depState(deps.tidi.enabled, deps.tidi.healthy);
  const llm = depState(deps.llm.enabled, deps.llm.healthy);

  return (
    <section className="settings-section">
      <div className="stat-grid">
        {statCards.map((c) => (
          <div key={c.label} className="stat-card">
            <span className="stat-value">{c.value}</span>
            <span className="stat-label">{c.label}</span>
          </div>
        ))}
      </div>

      <div className="panel-grid">
        <div className="admin-card">
          <div className="card-title">System</div>
          <div className="meter-row">
            <span>
              Arbeitsspeicher<span className="muted"> · {system.memUsedPercent} %</span>
            </span>
            <div className="meter">
              <div className="meter-fill" style={{ width: `${system.memUsedPercent}%` }} />
            </div>
            <span className="meter-value wide">
              {fmtBytes(system.memFree)} / {fmtBytes(system.memTotal)}
            </span>
          </div>
          <div className="meter-row">
            <span>CPU-Last</span>
            <div className="meter">
              <div className="meter-fill" style={{ width: `${system.cpuLoad}%` }} />
            </div>
            <span className="meter-value">{system.cpuLoad} %</span>
          </div>
          <div className="row">
            <span className="muted">Betriebszeit</span>
            <span>{system.uptimeHours.toLocaleString("de-DE")} h</span>
          </div>
          <div className="row">
            <span className="muted">Kerne</span>
            <span>{system.cpuCount}</span>
          </div>
          <div className="row">
            <span className="muted">Plattform</span>
            <span>{system.platform}</span>
          </div>
        </div>

        <div className="admin-card">
          <div className="card-title">Abhängigkeiten</div>
          <div className="row">
            <span>Datenbank</span>
            <span className={`dep-state ${db.level}`}>{db.label}</span>
          </div>
          <div className="row">
            <span>TiDi</span>
            <span className={`dep-state ${tidi.level}`}>{tidi.label}</span>
          </div>
          <div className="row">
            <span>KI (LLM)</span>
            <span className={`dep-state ${llm.level}`}>{llm.label}</span>
          </div>
        </div>

        <div className="admin-card">
          <div className="card-title">Meldungen</div>
          <ul className="msg-list">
            {messages.length === 0 && <li className="empty-text">Keine Meldungen.</li>}
            {messages.map((m, i) => (
              <li key={i} className={`msg ${m.level}`}>
                {m.text}
              </li>
            ))}
          </ul>
        </div>
      </div>

      <div className="admin-card version-panel">
        <div className="card-title">Versionen</div>
        <table className="version-table">
          <tbody>
            {[
              ["Cockpit", versions.app],
              ["Next.js", versions.next],
              ["React", versions.react],
              ["Node", versions.node],
              ["PostgreSQL", versions.postgres],
            ].map(([name, value]) => (
              <tr key={name}>
                <td className="version-name">{name}</td>
                <td className="mono">{value || "–"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
