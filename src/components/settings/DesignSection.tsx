"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { THEME_COLOR_KEYS, type ThemeColorKey, type ThemeConfig } from "@/lib/theme-tokens";
import { DESIGNS, type Design } from "@/lib/design-tokens";

type ApiShape = { theme: ThemeConfig; defaults: ThemeConfig };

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

/**
 * The corporate design of the whole interface (netcup or Anexia). Saving reloads
 * the page: the design is an attribute the root layout renders on <html>.
 */
function DesignPicker() {
  const t = useTranslations("settings.design");
  const [design, setDesign] = useState<Design | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetchJson<{ design: Design }>("/api/admin/settings/design")
      .then((d) => setDesign(d.design))
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, []);

  async function choose(next: Design) {
    if (next === design || busy) return;
    setBusy(true);
    setError(null);
    try {
      await fetchJson("/api/admin/settings/design", { method: "PUT", body: JSON.stringify({ design: next }) });
      window.location.reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  return (
    <div className="admin-card">
      <div className="card-title">{t("designTitle")}</div>
      {error && <p className="error-text" role="alert">{error}</p>}
      <div className="design-choices" role="radiogroup" aria-label={t("designTitle")}>
        {DESIGNS.map((d) => (
          <button
            key={d}
            type="button"
            role="radio"
            aria-checked={design === d}
            className={`design-choice design-choice-${d}${design === d ? " on" : ""}`}
            disabled={busy || design === null}
            onClick={() => choose(d)}
          >
            <span className="design-swatches" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            <b>{t(`designs.${d}.name`)}</b>
            <small>{t(`designs.${d}.hint`)}</small>
          </button>
        ))}
      </div>
      <p className="hint-text">{t("designHint")}</p>
    </div>
  );
}

export function DesignSection() {
  const t = useTranslations("settings.design");
  const tc = useTranslations("common");
  const [draft, setDraft] = useState<ThemeConfig | null>(null);
  const [defaults, setDefaults] = useState<ThemeConfig | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    fetchJson<ApiShape>("/api/admin/settings/theme")
      .then((d) => {
        setDraft(d.theme);
        setDefaults(d.defaults);
      })
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, []);

  function setColor(side: "light" | "dark", key: ThemeColorKey, value: string) {
    setDraft((th) => (th ? { ...th, [side]: { ...th[side], [key]: value } } : th));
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
        {error && <p className="error-text" role="alert">{error}</p>}
        <p className="empty-text">{tc("loading")}</p>
      </section>
    );
  }

  const column = (side: "light" | "dark", title: string) => (
    <div className="admin-card">
      <div className="card-title">{title}</div>
      {THEME_COLOR_KEYS.map((key) => (
        <label key={`${side}-${key}`} className="color-row">
          <span>
            {t(`colorLabels.${key}`)}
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
      <DesignPicker />
      {error && <p className="error-text" role="alert">{error}</p>}
      <div className="theme-columns">
        {column("light", t("light"))}
        {column("dark", t("dark"))}
      </div>
      <div className="admin-card">
        <p className="hint-text">{t("hint")}</p>
        <div className="field-actions">
          <button type="button" className="btn primary" disabled={busy} onClick={save}>
            {tc("save")}
          </button>
          {saved && <span className="success-text">{tc("saved")} ✓</span>}
          <button type="button" className="btn" onClick={reset}>
            {tc("reset")}
          </button>
        </div>
      </div>
    </section>
  );
}
