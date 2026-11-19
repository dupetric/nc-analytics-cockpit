"use client";

import { useEffect, useState } from "react";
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
  const [form, setForm] = useState<Brand>(EMPTY);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const set = <K extends keyof Brand>(key: K, value: Brand[K]) => setForm((f) => ({ ...f, [key]: value }));

  useEffect(() => {
    fetchJson<Brand>("/api/admin/settings/brand")
      .then((b) => {
        setForm({ ...EMPTY, ...b });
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
        body: JSON.stringify(form),
      });
      setForm({ ...EMPTY, ...saved });
      setSuccess("Marken-Identity gespeichert – gilt nach dem Neuladen im ganzen Cockpit.");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="settings-section">
      {error && <p className="error-text">{error}</p>}
      {success && <p className="success-text">{success}</p>}

      <div className="admin-card">
        <div className="card-title">Marken-Identity (Whitelabel)</div>
        <p className="hint-text">
          Diese Werte erscheinen als App-Name, Untertitel, Beschreibung, Logo/Favicon und (optional)
          als Repo-/Issue-Link. Sie überschreiben die Env-Defaults (<code>BRAND_*</code>).
        </p>

        <div style={{ display: "flex", flexDirection: "column", gap: 12, maxWidth: 480 }}>
          <div className="field-row">
            <label className="field-label">Name</label>
            <input className="field-input" value={form.name} onChange={(e) => set("name", e.target.value)} />
          </div>
          <div className="field-row">
            <label className="field-label">Untertitel</label>
            <input className="field-input" value={form.sub} onChange={(e) => set("sub", e.target.value)} />
          </div>
          <div className="field-row">
            <label className="field-label">Beschreibung</label>
            <input className="field-input" value={form.description} onChange={(e) => set("description", e.target.value)} />
          </div>
          <div className="field-row">
            <label className="field-label">Logo / Favicon (Pfad unter /public)</label>
            <input className="field-input" value={form.logo} onChange={(e) => set("logo", e.target.value)} placeholder="/logo.svg" />
            <div style={{ marginTop: 4 }}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={form.logo || "/logo.svg"} alt="" style={{ width: 36, height: 36, borderRadius: 8 }} />
            </div>
          </div>
          <div className="field-row">
            <label className="field-label">Repo-/Quellcode-URL (leer = keine Links)</label>
            <input
              className="field-input"
              type="url"
              value={form.repoUrl ?? ""}
              onChange={(e) => set("repoUrl", e.target.value)}
              placeholder="https://…"
            />
          </div>
          <div className="field-actions">
            <button type="button" className="btn primary" disabled={busy || !loaded || !form.name.trim()} onClick={save}>
              Speichern
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
