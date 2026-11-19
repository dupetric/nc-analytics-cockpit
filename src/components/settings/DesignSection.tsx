"use client";

import { useEffect, useState } from "react";
import { THEME_COLOR_KEYS, type ThemeColorKey, type ThemeConfig } from "@/lib/theme-tokens";

type ApiShape = { theme: ThemeConfig; defaults: ThemeConfig; labels: Record<ThemeColorKey, string> };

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

function clone(t: ThemeConfig): ThemeConfig {
  return { light: { ...t.light }, dark: { ...t.dark } };
}

export function DesignSection() {
  const [draft, setDraft] = useState<ThemeConfig | null>(null);
  const [defaults, setDefaults] = useState<ThemeConfig | null>(null);
  const [labels, setLabels] = useState<Record<ThemeColorKey, string>>({} as Record<ThemeColorKey, string>);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    fetchJson<ApiShape>("/api/admin/settings/theme")
      .then((d) => {
        setDraft(d.theme);
        setDefaults(d.defaults);
        setLabels(d.labels);
      })
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, []);

  function setColor(side: "light" | "dark", key: ThemeColorKey, value: string) {
    setDraft((t) => (t ? { ...t, [side]: { ...t[side], [key]: value } } : t));
  }

  async function save() {
    if (!draft) return;
    setError(null);
    setSaved(false);
    setBusy(true);
    try {
      await fetchJson("/api/admin/settings/theme", {
        method: "PUT",
        body: JSON.stringify({ light: draft.light, dark: draft.dark }),
      });
      setSaved(true);
      window.setTimeout(() => setSaved(false), 2000);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  function reset() {
    if (!defaults) return;
    setDraft(clone(defaults));
  }

  if (!draft) {
    return (
      <section className="settings-section">
        {error && <p className="error-text">{error}</p>}
        <p className="empty-text">Lädt…</p>
      </section>
    );
  }

  const column = (side: "light" | "dark", title: string) => (
    <div className="admin-card">
      <div className="card-title">{title}</div>
      {THEME_COLOR_KEYS.map((key) => (
        <label key={`${side}-${key}`} className="color-row">
          <span>
            {labels[key] ?? key}
            <em className="hint-text" style={{ marginLeft: 6, textTransform: "none", letterSpacing: 0 }}>
              {draft[side][key]}
            </em>
          </span>
          <input type="color" value={draft[side][key]} onChange={(e) => setColor(side, key, e.target.value)} />
        </label>
      ))}
    </div>
  );

  return (
    <section className="settings-section">
      {error && <p className="error-text">{error}</p>}
      <div className="theme-columns">
        {column("light", "Helles Theme")}
        {column("dark", "Dunkles Theme")}
      </div>
      <div className="admin-card">
        <div className="card-title">Hinweise</div>
        <p className="hint-text">
          Geändert werden nur die Markenfarben (Dark + Light). Text-/Kontrast-Tokens (z. B.{" "}
          <code className="mono">--ink</code>, <code className="mono">--line</code>) bleiben fest,
          damit die Lesbarkeit erhalten bleibt. Charts übernehmen die Farben automatisch
          (sie lesen dieselben CSS-Variablen). „Zurücksetzen“ stellt die Standardwerte wieder her.
        </p>
        <div className="field-actions">
          <button type="button" className="btn primary" disabled={busy} onClick={save}>
            Speichern
          </button>
          {saved && <span className="success-text">Gespeichert ✓</span>}
          <button type="button" className="btn small" onClick={reset}>
            Zurücksetzen
          </button>
        </div>
      </div>
    </section>
  );
}
