"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import type { OverviewStats } from "@/app/api/admin/stats/route";
import { fetchSettingsJson, toSettingsFetchError, type SettingsFetchError } from "./api";
import { SettingsLoadError } from "./SettingsLoadError";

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
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<SettingsFetchError | null>(null);
  const reqIdRef = useRef(0);

  const load = useCallback(async () => {
    const reqId = ++reqIdRef.current;
    setLoading(true);
    try {
      const data = await fetchSettingsJson<OverviewStats>("/api/admin/stats");
      if (reqId !== reqIdRef.current) return;
      setStats(data);
      setLoadError(null);
    } catch (e) {
      if (reqId !== reqIdRef.current) return;
      setLoadError(toSettingsFetchError(e));
    } finally {
      if (reqId === reqIdRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    return () => {
      reqIdRef.current += 1;
    };
  }, [load]);

  if (loadError && !stats) {
    return (
      <section className="settings-section">
        <SettingsLoadError error={loadError} onRetry={() => void load()} retrying={loading} />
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

  const depLabel = (dep: "db" | "clickhouse" | "ai") => {
    if (dep === "clickhouse" && !t.has("depLabels.clickhouse")) return "ClickHouse";
    return t(`depLabels.${dep}`);
  };

  const versionLabel = (key: "app" | "next" | "react" | "node" | "postgres" | "clickhouse") => {
    if (key === "clickhouse" && !t.has("versionRows.clickhouse")) return "ClickHouse";
    return t(`versionRows.${key}`);
  };

  const renderMessageText = (m: OverviewStats["messages"][number]) => {
    if (t.has(`messagesKeys.${m.key}`)) {
      return t(`messagesKeys.${m.key}`, m.params ?? {});
    }
    if (m.key === "chOk") return "ClickHouse verbunden.";
    if (m.key === "chDown") return "ClickHouse konfiguriert, aber nicht erreichbar.";
    return m.key;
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
          <h3 className="card-title">{t("system")}</h3>
          <div className="meter-row">
            <div className="meter-head">
              <span>
                {t("systemLabels.ram")}
                <span className="muted"> · {system.memUsedPercent}{"\u00A0"}%</span>
              </span>
              <span className="meter-value wide">
                {fmtBytes(system.memFree)} / {fmtBytes(system.memTotal)}
              </span>
            </div>
            <div className="meter">
              <div
                className={`meter-fill${system.memUsedPercent >= 85 ? " bad" : system.memUsedPercent >= 70 ? " warn" : ""}`}
                style={{ width: `${system.memUsedPercent}%` }}
              />
            </div>
          </div>
          <div className="meter-row">
            <div className="meter-head">
              <span>{t("systemLabels.cpu")}</span>
              <span className="meter-value">{system.cpuLoad}{"\u00A0"}%</span>
            </div>
            <div className="meter">
              <div
                className={`meter-fill${system.cpuLoad >= 85 ? " bad" : system.cpuLoad >= 70 ? " warn" : ""}`}
                style={{ width: `${system.cpuLoad}%` }}
              />
            </div>
          </div>
          <dl className="settings-kv">
            <div className="settings-kv-row">
              <dt>{t("systemLabels.uptime")}</dt>
              <dd>{system.uptimeHours.toLocaleString("de-DE")}{"\u00A0"}h</dd>
            </div>
            <div className="settings-kv-row">
              <dt>{t("systemLabels.cores")}</dt>
              <dd>{system.cpuCount}</dd>
            </div>
            <div className="settings-kv-row">
              <dt>{t("systemLabels.platform")}</dt>
              <dd>{system.platform}</dd>
            </div>
          </dl>
        </div>

        <div className="admin-card">
          <h3 className="card-title">{t("deps")}</h3>
          <dl className="settings-kv">
            {(["db", "clickhouse", "ai"] as const).map((dep) => {
              const info = dep === "db" ? deps.db : dep === "clickhouse" ? deps.clickhouse : deps.llm;
              const row = depRow(info?.enabled, info?.healthy);
              return (
                <div key={dep} className="settings-kv-row">
                  <dt>{depLabel(dep)}</dt>
                  <dd className={`dep-state ${row.cls}`}>{row.label}</dd>
                </div>
              );
            })}
          </dl>
        </div>

        <div className="admin-card">
          <h3 className="card-title">{t("messages")}</h3>
          <ul className="msg-list">
            {messages.length === 0 && <li className="empty-text">{t("noMessages")}</li>}
            {messages.map((m, i) => (
              <li key={i} className={`msg ${m.level}`}>
                {renderMessageText(m)}
              </li>
            ))}
          </ul>
        </div>
      </div>

      <div className="admin-card">
        <h3 className="card-title">{t("versions")}</h3>
        <dl className="settings-kv">
          {(
            [
              ["app", versions.app],
              ["next", versions.next],
              ["react", versions.react],
              ["node", versions.node],
              ["postgres", versions.postgres],
              ["clickhouse", versions.clickhouse],
            ] as const
          ).map(([key, value]) => (
            <div key={key} className="settings-kv-row">
              <dt>{versionLabel(key)}</dt>
              <dd className="mono">{value || "–"}</dd>
            </div>
          ))}
        </dl>
      </div>
    </section>
  );
}
