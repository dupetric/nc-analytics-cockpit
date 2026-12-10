"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { TOKEN_SCOPE_GROUPS } from "@/lib/api/scope-groups";
import type { TokenRecord } from "@/lib/api/tokens";
import type { AdminUser } from "@/lib/admin";
import { fetchSettingsJson, formatSettingsError, toSettingsFetchError, type SettingsFetchError } from "./api";
import { SettingsLoadError } from "./SettingsLoadError";

type Created = { record: TokenRecord; secret: string };

export function TokensSection() {
  const t = useTranslations("settings.tokens");
  const tErr = useTranslations("settings.loadError");
  const tc = useTranslations("common");
  const baseId = useId();
  const [tokens, setTokens] = useState<TokenRecord[]>([]);
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<SettingsFetchError | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<Created | null>(null);
  const [form, setForm] = useState({
    userId: "",
    name: "",
    scopes: [] as string[],
    days: "",
  });
  const reqIdRef = useRef(0);

  const load = useCallback(async () => {
    const reqId = ++reqIdRef.current;
    setLoading(true);
    try {
      const [tok, usrs] = await Promise.all([
        fetchSettingsJson<TokenRecord[]>("/api/admin/tokens"),
        fetchSettingsJson<AdminUser[]>("/api/admin/users"),
      ]);
      if (reqId !== reqIdRef.current) return;
      setTokens(tok);
      setUsers(usrs);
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
    };
  }, [load]);

  function toggleScope(scope: string) {
    setForm((f) => ({
      ...f,
      scopes: f.scopes.includes(scope) ? f.scopes.filter((s) => s !== scope) : [...f.scopes, scope],
    }));
  }

  async function create() {
    setError(null);
    setSuccess(null);
    setBusy(true);
    try {
      const days = form.days ? Number(form.days) : null;
      const createdToken = await fetchSettingsJson<Created>("/api/admin/tokens", {
        method: "POST",
        body: JSON.stringify({
          userId: Number(form.userId),
          name: form.name,
          scopes: form.scopes,
          expiresInDays: days && days > 0 ? days : null,
        }),
      });
      setCreated(createdToken);
      setForm({ userId: "", name: "", scopes: [], days: "" });
      setCreating(false);
      setSuccess(t("created"));
      await load();
    } catch (e) {
      setError(formatSettingsError(e, tErr("actionFailed")));
    } finally {
      setBusy(false);
    }
  }

  async function revoke(id: number) {
    if (!window.confirm(t("confirmRevoke"))) return;
    setError(null);
    try {
      await fetchSettingsJson(`/api/admin/tokens/${id}`, { method: "DELETE" });
      await load();
    } catch (e) {
      setError(formatSettingsError(e, tErr("actionFailed")));
    }
  }

  return (
    <section className="settings-section">
      {!loaded && loadError ? (
        <SettingsLoadError error={loadError} onRetry={() => void load()} retrying={loading} />
      ) : !loaded ? (
        <p className="empty-text">{tc("loading")}</p>
      ) : (
        <>
          {error && (
            <p className="settings-alert error" role="alert">
              {error}
            </p>
          )}
          {success && (
            <p className="settings-alert ok" role="status" aria-live="polite">
              {success}
            </p>
          )}

          {created && (
            <div className="settings-secret-box" role="status">
              <div className="settings-subhead">{t("secretTitle")}</div>
              <p className="hint-text">{t("secretHint")}</p>
              <code className="mono settings-secret-value">{created.secret}</code>
            </div>
          )}

          {creating && (
            <div className="admin-card">
              <div className="settings-card-head">
                <h3 className="card-title">{t("new")}</h3>
              </div>
              <div className="settings-form-grid">
                <div className="field-row">
                  <label className="field-label" htmlFor={`${baseId}-user`}>
                    {t("user")}
                  </label>
                  <select
                    id={`${baseId}-user`}
                    className="field-input"
                    value={form.userId}
                    onChange={(e) => setForm((f) => ({ ...f, userId: e.target.value }))}
                  >
                    <option value="" disabled>
                      {t("user")}…
                    </option>
                    {users.map((u) => (
                      <option key={u.id} value={u.id}>
                        {u.username ?? u.subject} · {u.role}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="field-row">
                  <label className="field-label" htmlFor={`${baseId}-name`}>
                    {t("name")}
                  </label>
                  <input
                    id={`${baseId}-name`}
                    className="field-input"
                    value={form.name}
                    onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                    placeholder="CI, Agent, Report-Tool"
                  />
                </div>
                <div className="field-row">
                  <label className="field-label" htmlFor={`${baseId}-days`}>
                    {t("days")}
                  </label>
                  <input
                    id={`${baseId}-days`}
                    className="field-input"
                    type="number"
                    min="1"
                    value={form.days}
                    onChange={(e) => setForm((f) => ({ ...f, days: e.target.value }))}
                  />
                </div>
              </div>

              <div className="field-row">
                <span className="field-label">{t("scopes")}</span>
                <div className="settings-chip-list" role="group" aria-label={t("scopes")}>
                  <button
                    type="button"
                    className={`chip${form.scopes.length === 0 || form.scopes.includes("read") ? " on" : ""}`}
                    aria-pressed={form.scopes.length === 0 || form.scopes.includes("read")}
                    onClick={() => toggleScope("read")}
                  >
                    {t("readAll")}
                  </button>
                  {TOKEN_SCOPE_GROUPS.map((s) => (
                    <button
                      key={s}
                      type="button"
                      className={`chip${form.scopes.includes(s) ? " on" : ""}`}
                      aria-pressed={form.scopes.includes(s)}
                      onClick={() => toggleScope(s)}
                    >
                      {s}
                    </button>
                  ))}
                </div>
                <p className="hint-text">{t("scopeHint")}</p>
              </div>

              <div className="settings-card-footer">
                <button type="button" className="btn primary" disabled={busy || !form.userId || !form.name} onClick={create}>
                  {t("create")}
                </button>
                <button type="button" className="btn quiet" onClick={() => setCreating(false)}>
                  {tc("cancel")}
                </button>
              </div>
            </div>
          )}

          <div className="admin-card">
            <div className="settings-card-head">
              <h3 className="card-title">{t("all")}</h3>
              {!creating && (
                <button type="button" className="btn primary small" onClick={() => setCreating(true)}>
                  + {t("newButton")}
                </button>
              )}
            </div>
            {tokens.length === 0 ? (
              <p className="empty-text">{t("none")}</p>
            ) : (
              <div className="tablewrap">
                <table className="admin-table">
                  <thead>
                    <tr>
                      <th>{t("user")}</th>
                      <th>{t("name")}</th>
                      <th>{t("scopes")}</th>
                      <th>{tc("created")}</th>
                      <th>{tc("expires")}</th>
                      <th>{tc("lastUsed")}</th>
                      <th className="row-actions" />
                    </tr>
                  </thead>
                  <tbody>
                    {tokens.map((tok) => (
                      <tr key={tok.id}>
                        <td>
                          <b>{tok.username ?? "?"}</b>
                        </td>
                        <td>{tok.name}</td>
                        <td className="mono">{tok.scopes}</td>
                        <td>{new Date(tok.createdAt).toLocaleDateString("de-DE")}</td>
                        <td>{tok.expiresAt ? new Date(tok.expiresAt).toLocaleDateString("de-DE") : "–"}</td>
                        <td>{tok.lastUsedAt ? new Date(tok.lastUsedAt).toLocaleString("de-DE") : "–"}</td>
                        <td className="row-actions">
                          {tok.revokedAt ? (
                            <span className="hint-text">{tc("revoked")}</span>
                          ) : (
                            <button type="button" className="btn danger small" onClick={() => revoke(tok.id)}>
                              {t("revoke")}
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}

      <div className="admin-card">
        <h3 className="card-title">{t("endpointsTitle")}</h3>
        <div className="settings-pref-row">
          <div className="settings-pref-text">
            <div className="settings-pref-label">{t("apiTitle")}</div>
            <p className="hint-text">{t("apiText")}</p>
          </div>
          <div className="field-actions">
            <a className="btn small" href="/api/v1/docs" target="_blank" rel="noreferrer">
              {t("swagger")}
            </a>
            <a className="btn small" href="/api/v1/openapi.json" target="_blank" rel="noreferrer">
              {t("spec")}
            </a>
          </div>
        </div>
        <div className="settings-pref-row">
          <div className="settings-pref-text">
            <div className="settings-pref-label">{t("mcpTitle")}</div>
            <p className="hint-text">{t("mcpText")}</p>
          </div>
          <code className="pill-tag mono">/mcp</code>
        </div>
      </div>
    </section>
  );
}
