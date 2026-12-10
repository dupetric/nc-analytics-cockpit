"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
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
  return `${v.toLocaleString("de-DE", { maximumFractionDigits: 1 })}\u00A0${units[i]}`;
}

export function OverviewSection() {
  const t = useTranslations("settings.overview");
  const tc = useTranslations("common");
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
        <p className="error-text" role="alert">{error}</p>
      </section>
    );
  }
  if (!stats) {
    return (
      <section className="settings-section">
        <p className="empty-text">{tc("loading")}</p>
      </section>
    );
  }

  const { counts, system, deps, versions, messages } = stats;

  const statCards = [
    { key: "users", value: `${counts.usersActive.toLocaleString("de-DE")} / ${counts.usersTotal.toLocaleString("de-DE")}` },
    { key: "teams", value: counts.teams.toLocaleString("de-DE") },
    { key: "snapshots", value: counts.snapshots.toLocaleString("de-DE") },
    { key: "dataSources", value: counts.dataSources.toLocaleString("de-DE") },
    { key: "reportRuns", value: counts.reportRuns.toLocaleString("de-DE") },
  ];

  const depRow = (enabled: boolean | undefined, healthy: boolean | undefined) => {
    const cls = enabled === false || enabled === undefined ? "disabled" : healthy === false ? "down" : "ok";
    return { cls, label: t(`depStates.${cls}`) };
  };

  return (
    <section className="settings-section">
      <div className="stat-grid">
        {statCards.map((c) => (
          <div key={c.key} className="stat-card">
            <span className="stat-value">{c.value}</span>
            <span className="stat-label">{t(`statCards.${c.key}`)}</span>
          </div>
        ))}
      </div>

      <div className="panel-grid">
        <div className="admin-card">
          <div className="card-title">{t("system")}</div>
          <div className="meter-row">
            <span>
              {t("systemLabels.ram")}
              <span className="muted"> · {system.memUsedPercent}{"\u00A0"}%</span>
            </span>
            <div className="meter">
              <div className="meter-fill" style={{ width: `${system.memUsedPercent}%` }} />
            </div>
            <span className="meter-value wide">
              {fmtBytes(system.memFree)} / {fmtBytes(system.memTotal)}
            </span>
          </div>
          <div className="meter-row">
            <span>{t("systemLabels.cpu")}</span>
            <div className="meter">
              <div className="meter-fill" style={{ width: `${system.cpuLoad}%` }} />
            </div>
            <span className="meter-value">{system.cpuLoad}{"\u00A0"}%</span>
          </div>
          <div className="row">
            <span className="muted">{t("systemLabels.uptime")}</span>
            <span>{system.uptimeHours.toLocaleString("de-DE")}{"\u00A0"}h</span>
          </div>
          <div className="row">
            <span className="muted">{t("systemLabels.cores")}</span>
            <span>{system.cpuCount}</span>
          </div>
          <div className="row">
            <span className="muted">{t("systemLabels.platform")}</span>
            <span>{system.platform}</span>
          </div>
        </div>

        <div className="admin-card">
          <div className="card-title">{t("deps")}</div>
          {(["db", "ai"] as const).map((dep) => {
            const info = dep === "db" ? deps.db : deps.llm;
            const row = depRow(info.enabled, info.healthy);
            return (
              <div key={dep} className="row">
                <span>{t(`depLabels.${dep}`)}</span>
                <span className={`dep-state ${row.cls}`}>{row.label}</span>
              </div>
            );
          })}
        </div>

        <div className="admin-card">
          <div className="card-title">{t("messages")}</div>
          <ul className="msg-list">
            {messages.length === 0 && <li className="empty-text">{t("noMessages")}</li>}
            {messages.map((m, i) => (
              <li key={i} className={`msg ${m.level}`}>
                {t(`messagesKeys.${m.key}`, m.params ?? {})}
              </li>
            ))}
          </ul>
        </div>
      </div>

      <div className="admin-card version-panel">
        <div className="card-title">{t("versions")}</div>
        <table className="version-table">
          <tbody>
            {(
              [
                ["app", versions.app],
                ["next", versions.next],
                ["react", versions.react],
                ["node", versions.node],
                ["postgres", versions.postgres],
              ] as const
            ).map(([key, value]) => (
              <tr key={key}>
                <td className="version-name">{t(`versionRows.${key}`)}</td>
                <td className="mono">{value || "–"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
