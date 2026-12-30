"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import type { AuditLogRecord } from "@/lib/audit";
import { fetchSettingsJson, toSettingsFetchError, type SettingsFetchError } from "./api";
import { SettingsLoadError } from "./SettingsLoadError";

const LIMIT_OPTIONS = [50, 100, 250, 500] as const;

type AuditResponse = {
  entries: AuditLogRecord[];
};

function outcomeTone(outcome: string): "good" | "warn" | "bad" {
  if (outcome === "ok") return "good";
  if (outcome === "denied") return "warn";
  return "bad";
}

function formatAuditTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("de-DE", { timeZone: "Europe/Berlin" });
}

function formatMetaSummary(meta: Record<string, unknown>): string {
  const entries = Object.entries(meta ?? {});
  if (entries.length === 0) return "–";
  const text = JSON.stringify(meta);
  return text.length > 140 ? `${text.slice(0, 137)}…` : text;
}

export function AuditSection() {
  const t = useTranslations("settings");
  const tc = useTranslations("common");
  const baseId = useId();
  const [entries, setEntries] = useState<AuditLogRecord[]>([]);
  const [actionFilter, setActionFilter] = useState("");
  const [appliedAction, setAppliedAction] = useState("");
  const [limit, setLimit] = useState<number>(100);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<SettingsFetchError | null>(null);
  const reqIdRef = useRef(0);

  const label = (key: string, fallback: string) => (t.has(`audit.${key}`) ? t(`audit.${key}`) : fallback);

  const queryParams = useMemo(() => {
    const sp = new URLSearchParams();
    if (appliedAction.trim()) sp.set("action", appliedAction.trim());
    sp.set("limit", String(limit));
    return sp;
  }, [appliedAction, limit]);

  const load = useCallback(async () => {
    const reqId = ++reqIdRef.current;
    setLoading(true);
    try {
      const data = await fetchSettingsJson<AuditResponse>(`/api/admin/audit?${queryParams.toString()}`);
      if (reqId !== reqIdRef.current) return;
      setEntries(Array.isArray(data.entries) ? data.entries : []);
      setLoaded(true);
      setLoadError(null);
    } catch (e) {
      if (reqId !== reqIdRef.current) return;
      setLoadError(toSettingsFetchError(e));
    } finally {
      if (reqId === reqIdRef.current) setLoading(false);
    }
  }, [queryParams]);

  useEffect(() => {
    void load();
    return () => {
      reqIdRef.current += 1;
    };
  }, [load]);

  const csvHref = useMemo(() => {
    const sp = new URLSearchParams(queryParams);
    sp.set("format", "csv");
    return `/api/admin/audit?${sp.toString()}`;
  }, [queryParams]);

  function onFilterSubmit(e: React.FormEvent) {
    e.preventDefault();
    setAppliedAction(actionFilter.trim());
  }

  function onResetFilter() {
    setActionFilter("");
    setAppliedAction("");
  }

  if (!loaded && loadError) {
    return (
      <section className="settings-section">
        <SettingsLoadError error={loadError} onRetry={() => void load()} retrying={loading} />
      </section>
    );
  }

  if (!loaded) {
    return (
      <section className="settings-section">
        <p className="empty-text">{tc("loading")}</p>
      </section>
    );
  }

  return (
    <section className="settings-section">
      <div className="admin-card">
        <div className="settings-card-head">
          <div className="settings-card-header-stack">
            <h3 className="card-title">{label("filterTitle", "Filter & Export")}</h3>
            <p className="hint-text">
              {label(
                "hint",
                "Erfasst ausschließlich administrative Änderungen, Anmeldungen und Sicherheitsereignisse.",
              )}
            </p>
          </div>
          <div className="field-actions">
            <button type="button" className="btn small" disabled={loading} onClick={() => void load()}>
              {label("refresh", "Aktualisieren")}
            </button>
            <a className="btn small" href={csvHref} download="audit-logs.csv">
              {label("exportCsv", "CSV exportieren")}
            </a>
          </div>
        </div>

        <form className="settings-form-grid" onSubmit={onFilterSubmit}>
          <div className="field-row">
            <label className="field-label" htmlFor={`${baseId}-action`}>
              {label("actionFilter", "Aktion")}
            </label>
            <input
              id={`${baseId}-action`}
              className="field-input"
              value={actionFilter}
              onChange={(e) => setActionFilter(e.target.value)}
              placeholder={label("actionPlaceholder", "z. B. auth.login.local, admin.user.create")}
            />
          </div>

          <div className="field-row">
            <label className="field-label" htmlFor={`${baseId}-limit`}>
              {label("limit", "Einträge")}
            </label>
            <select
              id={`${baseId}-limit`}
              className="field-input"
              value={limit}
              onChange={(e) => setLimit(Number(e.target.value))}
            >
              {LIMIT_OPTIONS.map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </div>

          <div className="field-row">
            <span className="field-label">&nbsp;</span>
            <div className="field-actions">
              <button type="submit" className="btn primary small" disabled={loading}>
                {label("apply", "Filtern")}
              </button>
              {appliedAction && (
                <button type="button" className="btn quiet small" onClick={onResetFilter}>
                  {label("reset", "Zurücksetzen")}
                </button>
              )}
            </div>
          </div>
        </form>
      </div>

      <div className="table-card">
        {entries.length === 0 ? (
          <p className="empty-text">{label("empty", "Keine Audit-Einträge vorhanden.")}</p>
        ) : (
          <table className="admin-table">
            <thead>
              <tr>
                <th>{label("col.time", "Zeitpunkt")}</th>
                <th>{label("col.actor", "Akteur")}</th>
                <th>{label("col.action", "Aktion")}</th>
                <th>{label("col.target", "Ziel")}</th>
                <th>{label("col.outcome", "Ergebnis")}</th>
                <th>{label("col.details", "Details")}</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((entry) => {
                const target =
                  entry.targetType && entry.targetId
                    ? `${entry.targetType}:${entry.targetId}`
                    : entry.targetType || entry.targetId || "–";
                return (
                  <tr key={entry.id}>
                    <td className="mono">{formatAuditTime(entry.createdAt)}</td>
                    <td>
                      <b>{entry.actorSub}</b>
                      {entry.actorName && entry.actorName !== entry.actorSub ? (
                        <span className="hint-text"> · {entry.actorName}</span>
                      ) : null}
                    </td>
                    <td className="mono">{entry.action}</td>
                    <td className="mono">{target}</td>
                    <td>
                      <span className={`pill-tag ${outcomeTone(entry.outcome)}`}>{entry.outcome}</span>
                    </td>
                    <td className="mono">{formatMetaSummary(entry.meta)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}
