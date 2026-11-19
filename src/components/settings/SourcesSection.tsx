"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { SOURCE_KINDS, type DataSource, type SourceKind } from "@/lib/source-types";
import { SourceIcon } from "./SourceIcon";
import { SourceDialog } from "./SourceDialog";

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

type Form = { key: string; name: string; kind: SourceKind };

const EMPTY_FORM: Form = { key: "", name: "", kind: "tidi" };

export function SourcesSection() {
  const t = useTranslations("settings.sources");
  const tc = useTranslations("common");
  const [sources, setSources] = useState<DataSource[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState<Form>(EMPTY_FORM);
  const [openSource, setOpenSource] = useState<DataSource | null>(null);

  async function load() {
    setSources(await fetchJson<DataSource[]>("/api/admin/sources"));
  }

  useEffect(() => {
    load().catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, []);

  async function create() {
    setError(null);
    setBusy(true);
    try {
      await fetchJson("/api/admin/sources", {
        method: "POST",
        body: JSON.stringify({ key: form.key, name: form.name, kind: form.kind, config: {}, enabled: true }),
      });
      setForm(EMPTY_FORM);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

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

  return (
    <section className="settings-section">
      {error && <p className="error-text">{error}</p>}

      {openSource && (
        <SourceDialog source={openSource} onClose={() => setOpenSource(null)} />
      )}

      <div className="admin-card">
        <div className="card-title">{t("addTitle")}</div>
        <div className="teams-add">
          <div className="field-row">
            <label className="field-label">{t("col.key")}</label>
            <input className="field-input" value={form.key} onChange={(e) => setForm((f) => ({ ...f, key: e.target.value }))} placeholder="tidi" />
          </div>
          <div className="field-row">
            <label className="field-label">{t("col.name")}</label>
            <input className="field-input" value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} />
          </div>
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <span className="field-label">{t("type")}</span>
          <div className="source-type-picker">
            {SOURCE_KINDS.map((k) => (
              <button
                key={k}
                type="button"
                className={`chip source-type${form.kind === k ? " on" : ""}`}
                onClick={() => setForm((f) => ({ ...f, kind: k }))}
              >
                <SourceIcon kind={k} className="source-icon" />
                {t(`types.${k}`)}
              </button>
            ))}
          </div>
        </div>
        <p className="hint-text">{t("hint")}</p>
        <div className="field-actions">
          <button type="button" className="btn primary" disabled={busy || !form.name.trim() || !form.key.trim()} onClick={create}>
            {t("create")}
          </button>
        </div>
      </div>

      <div className="admin-card">
        <div className="card-title">{t("allTitle")}</div>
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
                    <td>{t(`types.${s.kind}`) ?? s.kind}</td>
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
