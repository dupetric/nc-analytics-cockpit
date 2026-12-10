"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { CockpitMark } from "@/components/CockpitMark";
import type { Brand } from "@/lib/brand";

const EMPTY: Brand = { name: "Analytics Cockpit", sub: "Cockpit", description: "Analytics und Berichte", logo: "/logo.svg", repoUrl: undefined };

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

export function BasicSettingsSection() {
  const t = useTranslations("settings.basics");
  const tc = useTranslations("common");
  const [form, setForm] = useState<Brand>(EMPTY);
  // Repo-URL wird nicht über die UI gepflegt, sondern bleibt Env-gesetzt (BRAND_REPO_URL).
  const [repoUrl, setRepoUrl] = useState<string | undefined>(undefined);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const set = <K extends keyof Brand>(key: K, value: Brand[K]) => setForm((f) => ({ ...f, [key]: value }));

  useEffect(() => {
    fetchJson<Brand>("/api/admin/settings/brand")
      .then((b) => {
        setForm({ ...EMPTY, ...b });
        setRepoUrl(b.repoUrl);
        setLoaded(true);
      })
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, []);

  async function save() {
    setError(null);
    setSuccess(null);
    setBusy(true);
    try {
      const saved = await fetchJson<Brand>("/api/admin/settings/brand", {
        method: "PUT",
        body: JSON.stringify({ ...form, repoUrl }), // repoUrl unverändert (Env)
      });
      setForm({ ...EMPTY, ...saved });
      setRepoUrl(saved.repoUrl);
      setSuccess(t("savedHint"));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="settings-section">
      {error && <p className="error-text" role="alert">{error}</p>}
      {success && <p className="success-text">{success}</p>}

      <div className="admin-card">
        <div className="card-title">{t("title")}</div>
        <p className="hint-text">{t("hint")}</p>

        <div style={{ display: "flex", flexDirection: "column", gap: 12, maxWidth: 480 }}>
          <div className="field-row">
            <label className="field-label">{t("field.name")}</label>
            <input className="field-input" value={form.name} onChange={(e) => set("name", e.target.value)} />
          </div>
          <div className="field-row">
            <label className="field-label">{t("field.sub")}</label>
            <input className="field-input" value={form.sub} onChange={(e) => set("sub", e.target.value)} />
          </div>
          <div className="field-row">
            <label className="field-label">{t("field.description")}</label>
            <input className="field-input" value={form.description} onChange={(e) => set("description", e.target.value)} />
          </div>
          <div className="field-row">
            <label className="field-label">{t("field.logo")}</label>
            <input className="field-input" value={form.logo} onChange={(e) => set("logo", e.target.value)} placeholder="/logo.svg" />
            <div style={{ marginTop: 4 }}>
              {!form.logo.trim() || form.logo.trim() === "/logo.svg" ? (
                <>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src="/logo.svg" alt="" className="logo-preview brand-mark-cube" />
                  <CockpitMark className="logo-preview brand-mark-anexia" />
                </>
              ) : (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={form.logo.trim()} alt="" className="logo-preview" />
              )}
            </div>
          </div>
          <div className="field-actions">
            <button type="button" className="btn primary" disabled={busy || !loaded || !form.name.trim()} onClick={save}>
              {tc("save")}
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
