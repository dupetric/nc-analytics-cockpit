"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { SOURCE_KINDS, type DataSource, type SourceKind } from "@/lib/source-types";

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

type Form = { key: string; name: string; kind: SourceKind; config: string; enabled: boolean };

const EMPTY_FORM: Form = { key: "", name: "", kind: "tidi", config: "{}", enabled: true };

export function SourcesSection() {
  const t = useTranslations("settings.sources");
  const tc = useTranslations("common");
  const [sources, setSources] = useState<DataSource[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [successT, setSuccess] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [form, setForm] = useState<Form>(EMPTY_FORM);

  const set = <K extends keyof Form>(key: K, value: Form[K]) => setForm((f) => ({ ...f, [key]: value }));

  async function load() {
    setSources(await fetchJson<DataSource[]>("/api/admin/sources"));
  }

  useEffect(() => {
    load().catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, []);

  function startEdit(s: DataSource) {
    setEditingId(s.id);
    setForm({ key: s.key, name: s.name, kind: s.kind, config: JSON.stringify(s.config, null, 2), enabled: s.enabled });
  }

  function reset() {
    setEditingId(null);
    setForm(EMPTY_FORM);
  }

  async function save() {
    setError(null);
    setBusy(true);
    try {
      let config: Record<string, unknown>;
      try {
        config = form.config.trim() ? (JSON.parse(form.config) as Record<string, unknown>) : {};
      } catch {
        throw new Error("Ungültiges JSON in der Konfiguration.");
      }
      if (editingId != null) {
        await fetchJson(`/api/admin/sources/${editingId}`, {
          method: "PATCH",
          body: JSON.stringify({ name: form.name, kind: form.kind, config, enabled: form.enabled }),
        });
      } else {
        await fetchJson("/api/admin/sources", {
          method: "POST",
          body: JSON.stringify({ key: form.key, name: form.name, kind: form.kind, config, enabled: form.enabled }),
        });
      }
      setSuccess(t("saved"));
      reset();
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

  return (
    <section className="settings-section">
      {error && <p className="error-text">{error}</p>}
      {successT && <p className="success-text">{successT}</p>}

      <div className="admin-card">
        <div className="card-title">{editingId != null ? t("editTitle") : t("addTitle")}</div>
        <div className="teams-add">
          <div className="field-row">
            <label className="field-label">{t("label.key")}</label>
            <input className="field-input" value={form.key} disabled={editingId != null} onChange={(e) => set("key", e.target.value)} placeholder="tidi" />
          </div>
          <div className="field-row">
            <label className="field-label">{t("label.name")}</label>
            <input className="field-input" value={form.name} onChange={(e) => set("name", e.target.value)} />
          </div>
          <div className="field-row">
            <label className="field-label">{t("label.kind")}</label>
            <select className="field-input" value={form.kind} onChange={(e) => set("kind", e.target.value as SourceKind)}>
              {SOURCE_KINDS.map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
            </select>
          </div>
          <div className="field-row">
            <label className="field-label">{t("label.config")}</label>
            <textarea
              className="field-input"
              rows={4}
              style={{ fontFamily: "ui-monospace, monospace", maxWidth: "none" }}
              value={form.config}
              onChange={(e) => set("config", e.target.value)}
            />
          </div>
          <div className="field-row">
            <label className="field-label">{tc("enabled")}</label>
            <label className="switch">
              <input type="checkbox" checked={form.enabled} onChange={(e) => set("enabled", e.target.checked)} />
              <span className="track" />
            </label>
          </div>
        </div>
        <p className="hint-text">{t("hint")}</p>
        <div className="field-actions">
          <button type="button" className="btn primary" disabled={busy || !form.name.trim() || (!editingId && !form.key.trim())} onClick={save}>
            {editingId != null ? tc("save") : t("create")}
          </button>
          {editingId != null && (
            <button type="button" className="btn" onClick={reset}>
              {tc("cancel")}
            </button>
          )}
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
                    <td className="mono">{s.key}</td>
                    <td>{s.name}</td>
                    <td>{s.kind}</td>
                    <td>
                      <label className="switch" title={s.enabled ? tc("enabled") : tc("disabled")}>
                        <input type="checkbox" checked={s.enabled} onChange={() => toggleEnabled(s)} />
                        <span className="track" />
                      </label>
                    </td>
                    <td className="row-actions">
                      <button type="button" className="btn small" onClick={() => startEdit(s)}>
                        {t("edit")}
                      </button>
                      <button
                        type="button"
                        className="btn danger small"
                        onClick={async () => {
                          if (!window.confirm(t("confirmDelete", { name: s.name }))) return;
                          setError(null);
                          try {
                            await fetchJson(`/api/admin/sources/${s.id}`, { method: "DELETE" });
                            await load();
                          } catch (e) {
                            setError(e instanceof Error ? e.message : String(e));
                          }
                        }}
                      >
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
