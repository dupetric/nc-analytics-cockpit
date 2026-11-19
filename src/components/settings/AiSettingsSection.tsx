"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { AI_KINDS, AI_TASKS, newProviderId, type AiConfig, type AiKind, type AiProvider, type AiTask } from "@/lib/ai-types";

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
  return (await res.json()) as T;
}

const EMPTY: AiConfig = { providers: [], assignments: {} };

export function AiSettingsSection() {
  const t = useTranslations("settings.ai");
  const tc = useTranslations("common");
  const [config, setConfig] = useState<AiConfig>(EMPTY);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [newP, setNewP] = useState<{ name: string; kind: AiKind; baseUrl: string; apiKey: string }>({
    name: "", kind: "openai", baseUrl: "", apiKey: "",
  });

  useEffect(() => {
    fetchJson<AiConfig>("/api/admin/settings/ai")
      .then(setConfig)
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, []);

  function upsertProvider(provider: AiProvider) {
    setConfig((c) => {
      const exists = c.providers.some((p) => p.id === provider.id);
      return { ...c, providers: exists ? c.providers.map((p) => (p.id === provider.id ? provider : p)) : [...c.providers, provider] };
    });
  }

  function updateAssignment(task: AiTask, patch: Partial<{ providerId: string; model: string }>) {
    setConfig((c) => ({ ...c, assignments: { ...c.assignments, [task]: { ...c.assignments[task], ...patch } } }));
  }

  async function save() {
    setError(null);
    setBusy(true);
    try {
      await fetchJson("/api/admin/settings/ai", { method: "PUT", body: JSON.stringify(config) });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="settings-section">
      {error && <p className="error-text">{error}</p>}

      <div className="admin-card">
        <div className="card-title">{t("providers")}</div>
        {config.providers.length === 0 ? (
          <p className="empty-text">{t("providersNone")}</p>
        ) : (
          <div className="tablewrap">
            <table className="admin-table">
              <thead>
                <tr>
                  <th>{t("name")}</th>
                  <th>{t("kind")}</th>
                  <th>{t("baseUrl")}</th>
                  <th>API-Key</th>
                  <th className="row-actions" />
                </tr>
              </thead>
              <tbody>
                {config.providers.map((p) => (
                  <tr key={p.id}>
                    <td>{p.name}</td>
                    <td>{p.kind}</td>
                    <td className="mono">{p.baseUrl || "–"}</td>
                    <td className="mono">{p.apiKey ? "••••" : "–"}</td>
                    <td className="row-actions">
                      <button
                        type="button"
                        className="btn danger small"
                        onClick={() => setConfig((c) => ({ ...c, providers: c.providers.filter((x) => x.id !== p.id) }))}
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

        <div className="teams-add">
          <div className="field-row">
            <label className="field-label">{t("name")}</label>
            <input className="field-input" value={newP.name} onChange={(e) => setNewP((p) => ({ ...p, name: e.target.value }))} placeholder="z. B. Ollama, OpenAI, …" />
          </div>
          <div className="field-row">
            <label className="field-label">{t("kind")}</label>
            <select className="field-input" value={newP.kind} onChange={(e) => setNewP((p) => ({ ...p, kind: e.target.value as AiKind }))}>
              {AI_KINDS.map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
            </select>
          </div>
          <div className="field-row">
            <label className="field-label">{t("baseUrl")}</label>
            <input className="field-input" value={newP.baseUrl} onChange={(e) => setNewP((p) => ({ ...p, baseUrl: e.target.value }))} placeholder="https://…" />
          </div>
          <div className="field-row">
            <label className="field-label">{t("apiKey")}</label>
            <input className="field-input" type="password" value={newP.apiKey} onChange={(e) => setNewP((p) => ({ ...p, apiKey: e.target.value }))} />
          </div>
          <div className="field-actions">
            <button
              type="button"
              className="btn primary"
              disabled={!newP.name.trim()}
              onClick={() => {
                if (!newP.name.trim()) return;
                upsertProvider({ id: newProviderId(), name: newP.name.trim(), kind: newP.kind, baseUrl: newP.baseUrl.trim() || undefined, apiKey: newP.apiKey.trim() || undefined });
                setNewP({ name: "", kind: "openai", baseUrl: "", apiKey: "" });
              }}
            >
              {t("addProvider")}
            </button>
          </div>
        </div>
      </div>

      <div className="admin-card">
        <div className="card-title">{t("assignmentsTitle")}</div>
        {AI_TASKS.map((task) => (
          <div key={task} className="row">
            <span>{t(`task.${task}`)}</span>
            <div style={{ display: "flex", gap: 8 }}>
              <select
                className="field-input"
                style={{ maxWidth: 220 }}
                value={config.assignments[task]?.providerId ?? ""}
                onChange={(e) => updateAssignment(task, { providerId: e.target.value })}
              >
                <option value="">{t("none")}</option>
                {config.providers.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
              <input
                className="field-input"
                style={{ maxWidth: 240 }}
                value={config.assignments[task]?.model ?? ""}
                onChange={(e) => updateAssignment(task, { model: e.target.value })}
                placeholder={t("model")}
              />
            </div>
          </div>
        ))}
        {config.providers.length === 0 && <p className="hint-text">{t("envHint")}</p>}
        <p className="hint-text">{t("keyNote")}</p>
        <div className="field-actions">
          <button type="button" className="btn primary" disabled={busy} onClick={save}>
            {tc("save")}
          </button>
          <span className="hint-text">{t("saveHint")}</span>
        </div>
      </div>
    </section>
  );
}
