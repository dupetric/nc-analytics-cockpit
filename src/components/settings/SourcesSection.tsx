"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { type DataSource, type SourceKind } from "@/lib/source-types";
import { SourceIcon } from "./SourceIcon";
import { SourceDialog } from "./SourceDialog";
import { SourceSetupWizard } from "./SourceSetupWizard";

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { headers: { "Content-Type": "application/json" }, ...init });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const body = await res.json();
      msg = typeof body?.error === "string" ? body.error : msg;
    } catch {
      /* ignore */
    }
    throw new Error(msg);
  }
  return res.status === 204 ? (undefined as T) : ((await res.json()) as T);
}

export function SourcesSection() {
  const t = useTranslations("settings.sources");
  const tc = useTranslations("common");
  const [sources, setSources] = useState<DataSource[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const [openSource, setOpenSource] = useState<DataSource | null>(null);
  const [wizardOpen, setWizardOpen] = useState(false);

  async function load() {
    setSources(await fetchJson<DataSource[]>("/api/admin/sources"));
  }

  useEffect(() => {
    load().catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, []);

  async function toggleEnabled(s: DataSource) {
    setError(null);
    try {
      await fetchJson(`/api/admin/sources/${s.id}`, { method: "PATCH", body: JSON.stringify({ enabled: !s.enabled }) });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function rename(s: DataSource) {
    const name = window.prompt(t("renameFor", { name: s.name }), s.name);
    if (!name || name === s.name) return;
    setError(null);
    try {
      await fetchJson(`/api/admin/sources/${s.id}`, { method: "PATCH", body: JSON.stringify({ name }) });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function remove(s: DataSource) {
    if (!window.confirm(t("confirmDelete", { name: s.name }))) return;
    setError(null);
    try {
      await fetchJson(`/api/admin/sources/${s.id}`, { method: "DELETE" });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  if (wizardOpen) {
    return (
      <section className="settings-section">
        <SourceSetupWizard
          onDone={(created) => {
            setWizardOpen(false);
            setFlash(t("created", { name: created.name }));
            load().catch((e) => setError(e instanceof Error ? e.message : String(e)));
          }}
          onCancel={() => setWizardOpen(false)}
        />
      </section>
    );
  }

  return (
    <section className="settings-section">
      {error && <p className="error-text">{error}</p>}
      {flash && <p className="success-text">{flash}</p>}

      {openSource && <SourceDialog source={openSource} onClose={() => setOpenSource(null)} />}

      <div className="admin-card">
        <div className="card-title card-title-row">
          <span>{t("allTitle")}</span>
          <button type="button" className="btn primary" onClick={() => setWizardOpen(true)}>
            + {t("wizard.addButton")}
          </button>
        </div>
        {sources.length === 0 ? (
          <p className="empty-text">{t("none")}</p>
        ) : (
          <div className="tablewrap">
            <table className="admin-table">
              <thead>
                <tr>
                  <th />
                  <th>{t("col.key")}</th>
                  <th>{t("col.name")}</th>
                  <th>{t("col.kind")}</th>
                  <th>{t("col.status")}</th>
                  <th className="row-actions" />
                </tr>
              </thead>
              <tbody>
                {sources.map((s) => (
                  <tr key={s.id}>
                    <td>
                      <button type="button" className="source-icon-btn" onClick={() => setOpenSource(s)} title={`${t("settingsCol")}: ${s.name}`}>
                        <SourceIcon kind={s.kind} className="source-icon" />
                      </button>
                    </td>
                    <td className="mono">{s.key}</td>
                    <td>{s.name}</td>
                    <td>{t(`types.${s.kind}`) ?? (s.kind as SourceKind)}</td>
                    <td>
                      <label className="switch" title={s.enabled ? tc("enabled") : tc("disabled")}>
                        <input type="checkbox" checked={s.enabled} onChange={() => toggleEnabled(s)} />
                        <span className="track" />
                      </label>
                    </td>
                    <td className="row-actions">
                      <button type="button" className="btn small" onClick={() => rename(s)}>
                        {t("rename")}
                      </button>
                      <button type="button" className="btn danger small" onClick={() => remove(s)}>
                        {tc("delete")}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
}
