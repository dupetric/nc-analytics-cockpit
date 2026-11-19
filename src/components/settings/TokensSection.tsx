"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { TOKEN_SCOPE_GROUPS } from "@/lib/api/scope-groups";
import type { TokenRecord } from "@/lib/api/tokens";
import type { AdminUser } from "@/lib/admin";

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

type Created = { record: TokenRecord; secret: string };

export function TokensSection() {
  const t = useTranslations("settings.tokens");
  const tc = useTranslations("common");
  const [tokens, setTokens] = useState<TokenRecord[]>([]);
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<Created | null>(null);
  const [form, setForm] = useState({
    userId: "",
    name: "",
    scopes: [] as string[],
    days: "",
  });

  async function load() {
    const [tok, usrs] = await Promise.all([
      fetchJson<TokenRecord[]>("/api/admin/tokens"),
      fetchJson<AdminUser[]>("/api/admin/users"),
    ]);
    setTokens(tok);
    setUsers(usrs);
  }

  useEffect(() => {
    load().catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, []);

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
      const createdToken = await fetchJson<Created>("/api/admin/tokens", {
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
      setSuccess(t("created"));
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function revoke(id: number) {
    if (!window.confirm(t("confirmRevoke"))) return;
    setError(null);
    try {
      await fetchJson(`/api/admin/tokens/${id}`, { method: "DELETE" });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <section className="settings-section">
      {error && <p className="error-text">{error}</p>}
      {success && <p className="success-text">{success}</p>}

      <div className="admin-card">
        <div className="card-title">{t("new")}</div>
        <div className="teams-add">
          <div className="field-row">
            <label className="field-label">{t("user")}</label>
            <select className="field-input" value={form.userId} onChange={(e) => setForm((f) => ({ ...f, userId: e.target.value }))}>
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
            <label className="field-label">{t("name")}</label>
            <input className="field-input" value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} placeholder="CI, Agent, Report-Tool" />
          </div>
          <div className="field-row">
            <label className="field-label">{t("days")}</label>
            <input className="field-input" type="number" min="1" value={form.days} onChange={(e) => setForm((f) => ({ ...f, days: e.target.value }))} />
          </div>
        </div>
        <div>
          <div className="field-label" style={{ marginBottom: 6 }}>
            {t("scopes")}
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            <button type="button" className={`chip${form.scopes.length === 0 || form.scopes.includes("read") ? " on" : ""}`} onClick={() => toggleScope("read")}>
              {t("readAll")}
            </button>
            {TOKEN_SCOPE_GROUPS.map((s) => (
              <button key={s} type="button" className={`chip${form.scopes.includes(s) ? " on" : ""}`} onClick={() => toggleScope(s)}>
                {s}
              </button>
            ))}
          </div>
          <p className="hint-text">{t("scopeHint")}</p>
        </div>
        <div className="field-actions">
          <button type="button" className="btn primary" disabled={busy || !form.userId || !form.name} onClick={create}>
            {t("create")}
          </button>
        </div>
        {created && (
          <div className="admin-card" style={{ borderColor: "var(--link)" }}>
            <div className="card-title">{t("secretTitle")}</div>
            <p className="hint-text">{t("secretHint")}</p>
            <code className="mono" style={{ wordBreak: "break-all" }}>
              {created.secret}
            </code>
          </div>
        )}
      </div>

      <div className="admin-card">
        <div className="card-title">{t("all")}</div>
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
                    <td>{tok.username ?? "?"}</td>
                    <td>{tok.name}</td>
                    <td>{tok.scopes}</td>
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
    </section>
  );
}
