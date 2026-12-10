"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { AI_KINDS, newProviderId, type AiConfig, type AiKind, type AiProvider } from "@/lib/ai-types";
import { fetchSettingsJson, formatSettingsError, toSettingsFetchError, type SettingsFetchError } from "./api";
import { SettingsLoadError } from "./SettingsLoadError";

const EMPTY: AiConfig = { providers: [], assignments: {} };

/**
 * AI provider and model settings. Only the active "chat" task (used by the
 * question field via `getChatConnection`) is exposed; unused legacy tasks
 * (image, embeddings, speech) are omitted from the UI.
 */
export function AiSettingsSection() {
  const t = useTranslations("settings.ai");
  const tErr = useTranslations("settings.loadError");
  const tc = useTranslations("common");
  const baseId = useId();
  const [config, setConfig] = useState<AiConfig>(EMPTY);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<SettingsFetchError | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [adding, setAdding] = useState(false);
  const [newP, setNewP] = useState<{ name: string; kind: AiKind; baseUrl: string; apiKey: string }>({
    name: "",
    kind: "openai",
    baseUrl: "",
    apiKey: "",
  });
  const timerRef = useRef<number | null>(null);
  const reqIdRef = useRef(0);

  const load = useCallback(async () => {
    const reqId = ++reqIdRef.current;
    setLoading(true);
    try {
      const data = await fetchSettingsJson<AiConfig>("/api/admin/settings/ai");
      if (reqId !== reqIdRef.current) return;
      setConfig(data);
      setLoaded(true);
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
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, [load]);

  function upsertProvider(provider: AiProvider) {
    setSaved(false);
    setConfig((c) => {
      const exists = c.providers.some((p) => p.id === provider.id);
      return { ...c, providers: exists ? c.providers.map((p) => (p.id === provider.id ? provider : p)) : [...c.providers, provider] };
    });
  }

  function updateChatAssignment(patch: Partial<{ providerId: string; model: string }>) {
    setSaved(false);
    setConfig((c) => ({
      ...c,
      assignments: {
        ...c.assignments,
        chat: { providerId: c.assignments.chat?.providerId ?? "", model: c.assignments.chat?.model ?? "", ...patch },
      },
    }));
  }

  async function save() {
    setError(null);
    setSaved(false);
    setBusy(true);
    try {
      const updated = await fetchSettingsJson<AiConfig>("/api/admin/settings/ai", {
        method: "PUT",
        body: JSON.stringify(config),
      });
      setConfig(updated);
      setSaved(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        setSaved(false);
      }, 3000);
    } catch (e) {
      setError(formatSettingsError(e, tErr("actionFailed")));
    } finally {
      setBusy(false);
    }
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
      {error && (
        <p className="settings-alert error" role="alert">
          {error}
        </p>
      )}

      {adding && (
        <div className="admin-card">
          <div className="settings-card-head">
            <h3 className="card-title">{t("addProvider")}</h3>
          </div>
          <div className="settings-form-grid">
            <div className="field-row">
              <label className="field-label" htmlFor={`${baseId}-pname`}>
                {t("name")}
              </label>
              <input
                id={`${baseId}-pname`}
                className="field-input"
                value={newP.name}
                onChange={(e) => setNewP((p) => ({ ...p, name: e.target.value }))}
                placeholder="z. B. netcup LLM, Ollama, OpenAI"
              />
            </div>
            <div className="field-row">
              <label className="field-label" htmlFor={`${baseId}-pkind`}>
                {t("kind")}
              </label>
              <select
                id={`${baseId}-pkind`}
                className="field-input"
                value={newP.kind}
                onChange={(e) => setNewP((p) => ({ ...p, kind: e.target.value as AiKind }))}
              >
                {AI_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {k}
                  </option>
                ))}
              </select>
            </div>
            <div className="field-row">
              <label className="field-label" htmlFor={`${baseId}-purl`}>
                {t("baseUrl")}
              </label>
              <input
                id={`${baseId}-purl`}
                className="field-input"
                value={newP.baseUrl}
                onChange={(e) => setNewP((p) => ({ ...p, baseUrl: e.target.value }))}
                placeholder="https://…"
              />
            </div>
            <div className="field-row">
              <label className="field-label" htmlFor={`${baseId}-pkey`}>
                {t("apiKey")}
              </label>
              <input
                id={`${baseId}-pkey`}
                className="field-input"
                type="password"
                value={newP.apiKey}
                onChange={(e) => setNewP((p) => ({ ...p, apiKey: e.target.value }))}
              />
            </div>
          </div>
          <div className="settings-card-footer">
            <button
              type="button"
              className="btn primary"
              disabled={!newP.name.trim()}
              onClick={() => {
                if (!newP.name.trim()) return;
                upsertProvider({
                  id: newProviderId(),
                  name: newP.name.trim(),
                  kind: newP.kind,
                  baseUrl: newP.baseUrl.trim() || undefined,
                  apiKey: newP.apiKey.trim() || undefined,
                });
                setNewP({ name: "", kind: "openai", baseUrl: "", apiKey: "" });
                setAdding(false);
              }}
            >
              {t("addProvider")}
            </button>
            <button type="button" className="btn quiet" onClick={() => setAdding(false)}>
              {tc("cancel")}
            </button>
          </div>
        </div>
      )}

      <div className="admin-card">
        <div className="settings-card-head">
          <div className="settings-card-header-stack">
            <h3 className="card-title">{t("providers")}</h3>
            <p className="hint-text">{t("keyNote")}</p>
          </div>
          {!adding && (
            <button type="button" className="btn primary small" onClick={() => setAdding(true)}>
              + {t("addProvider")}
            </button>
          )}
        </div>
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
                    <td>
                      <b>{p.name}</b>
                    </td>
                    <td>{p.kind}</td>
                    <td className="mono">{p.baseUrl || "–"}</td>
                    <td className="mono">{p.apiKey ? "••••" : "–"}</td>
                    <td className="row-actions">
                      <button
                        type="button"
                        className="btn danger small"
                        onClick={() => {
                          setSaved(false);
                          setConfig((c) => ({ ...c, providers: c.providers.filter((x) => x.id !== p.id) }));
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

      <div className="admin-card">
        <div className="settings-card-header-stack">
          <h3 className="card-title">{t("assignmentsTitle")}</h3>
          <p className="hint-text">{config.providers.length === 0 ? t("envHint") : t("saveHint")}</p>
        </div>

        <div className="settings-form-row">
          <div className="settings-pref-text">
            <label className="settings-pref-label" htmlFor={`${baseId}-chat-provider`}>
              {t("task.chat")}
            </label>
            <p className="hint-text">{t("task.chatHint")}</p>
          </div>
          <div className="settings-assign-inputs">
            <select
              id={`${baseId}-chat-provider`}
              className="field-input"
              aria-label={t("providers")}
              value={config.assignments.chat?.providerId ?? ""}
              onChange={(e) => updateChatAssignment({ providerId: e.target.value })}
            >
              <option value="">{t("none")}</option>
              {config.providers.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
            <input
              id={`${baseId}-chat-model`}
              className="field-input"
              aria-label={t("model")}
              value={config.assignments.chat?.model ?? ""}
              onChange={(e) => updateChatAssignment({ model: e.target.value })}
              placeholder={t("model")}
            />
          </div>
        </div>

        <div className="settings-card-footer">
          <button type="button" className="btn primary" disabled={busy} onClick={save}>
            {tc("save")}
          </button>
          {saved && (
            <span className="settings-status ok" role="status" aria-live="polite">
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <polyline points="20 6 9 17 4 12" />
              </svg>
              {tc("saved")}
            </span>
          )}
        </div>
      </div>
    </section>
  );
}
