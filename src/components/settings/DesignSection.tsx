"use client";

import { useCallback, useEffect, useId, useRef, useState, type CSSProperties } from "react";
import { useFormatter, useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { CockpitMark } from "@/components/CockpitMark";
import type { Brand } from "@/lib/brand";
import { DESIGNS, type Design } from "@/lib/design-tokens";
import { THEME_COLOR_KEYS, contrastRatio, type ThemeColorKey, type ThemeColors, type ThemeConfig } from "@/lib/theme-tokens";
import { fetchSettingsJson, formatSettingsError, toSettingsFetchError, type SettingsFetchError } from "./api";
import { SettingsLoadError } from "./SettingsLoadError";

type ThemeApiShape = { theme: ThemeConfig; defaults: ThemeConfig };

const EMPTY_BRAND: Brand = {
  name: "Analytics Cockpit",
  sub: "Cockpit",
  description: "Analytics und Berichte",
  logo: "/logo.svg",
  repoUrl: undefined,
};

function clone(t: ThemeConfig): ThemeConfig {
  return { light: { ...t.light }, dark: { ...t.dark } };
}

/**
 * Corporate design picker (netcup or Anexia). Saving reloads the page because
 * the root layout renders `data-design` on <html>.
 */
function DesignPicker() {
  const t = useTranslations("settings.design");
  const tErr = useTranslations("settings.loadError");
  const tc = useTranslations("common");
  const [design, setDesign] = useState<Design | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<SettingsFetchError | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reqIdRef = useRef(0);

  const load = useCallback(async () => {
    const reqId = ++reqIdRef.current;
    setLoading(true);
    try {
      const d = await fetchSettingsJson<{ design: Design }>("/api/admin/settings/design");
      if (reqId !== reqIdRef.current) return;
      setDesign(d.design);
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

  async function choose(next: Design) {
    if (next === design || busy) return;
    setBusy(true);
    setError(null);
    try {
      await fetchSettingsJson("/api/admin/settings/design", { method: "PUT", body: JSON.stringify({ design: next }) });
      window.location.reload();
    } catch (e) {
      setError(formatSettingsError(e, tErr("actionFailed")));
      setBusy(false);
    }
  }

  return (
    <div className="admin-card">
      <div className="settings-card-header-stack">
        <h3 className="card-title">{t("designTitle")}</h3>
        <p className="hint-text">{t("designHint")}</p>
      </div>
      {error && (
        <p className="settings-alert error" role="alert">
          {error}
        </p>
      )}
      {!design && loadError ? (
        <SettingsLoadError error={loadError} onRetry={() => void load()} retrying={loading} />
      ) : !design ? (
        <p className="empty-text">{tc("loading")}</p>
      ) : (
        <div className="design-choices" role="radiogroup" aria-label={t("designTitle")}>
          {DESIGNS.map((d) => (
            <button
              key={d}
              type="button"
              role="radio"
              aria-checked={design === d}
              className={`design-choice design-choice-${d}${design === d ? " on" : ""}`}
              disabled={busy}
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
      )}
    </div>
  );
}

/**
 * Instance branding (whitelabel name, description, logo). `sub` is no longer
 * displayed in the UI and omitted from the form, while preserved unchanged on
 * save so the API contract stays intact.
 */
function BrandIdentityCard() {
  const router = useRouter();
  const t = useTranslations("settings.basics");
  const tErr = useTranslations("settings.loadError");
  const tc = useTranslations("common");
  const baseId = useId();
  const [form, setForm] = useState<Brand>(EMPTY_BRAND);
  const [repoUrl, setRepoUrl] = useState<string | undefined>(undefined);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<SettingsFetchError | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const timerRef = useRef<number | null>(null);
  const reqIdRef = useRef(0);

  const set = <K extends keyof Brand>(key: K, value: Brand[K]) => {
    setSaved(false);
    setForm((f) => ({ ...f, [key]: value }));
  };

  const load = useCallback(async () => {
    const reqId = ++reqIdRef.current;
    setLoading(true);
    try {
      const b = await fetchSettingsJson<Brand>("/api/admin/settings/brand");
      if (reqId !== reqIdRef.current) return;
      setForm({ ...EMPTY_BRAND, ...b });
      setRepoUrl(b.repoUrl);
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

  async function save() {
    setError(null);
    setSaved(false);
    setBusy(true);
    try {
      const savedBrand = await fetchSettingsJson<Brand>("/api/admin/settings/brand", {
        method: "PUT",
        body: JSON.stringify({ ...form, repoUrl }),
      });
      setForm({ ...EMPTY_BRAND, ...savedBrand });
      router.refresh();
      setRepoUrl(savedBrand.repoUrl);
      setSaved(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        setSaved(false);
      }, 3500);
    } catch (e) {
      setError(formatSettingsError(e, tErr("actionFailed")));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="admin-card">
      <div className="settings-card-header-stack">
        <h3 className="card-title">{t("title")}</h3>
        <p className="hint-text">{t("hint")}</p>
      </div>

      {error && (
        <p className="settings-alert error" role="alert">
          {error}
        </p>
      )}

      {!loaded && loadError ? (
        <SettingsLoadError error={loadError} onRetry={() => void load()} retrying={loading} />
      ) : !loaded ? (
        <p className="empty-text">{tc("loading")}</p>
      ) : (
        <>
          <div className="settings-form-row">
            <div className="settings-pref-text">
              <label className="settings-pref-label" htmlFor={`${baseId}-name`}>
                {t("field.name")}
              </label>
              <p className="hint-text">{t("field.nameHint")}</p>
            </div>
            <div className="settings-form-control">
              <input
                id={`${baseId}-name`}
                className="field-input"
                value={form.name}
                onChange={(e) => set("name", e.target.value)}
              />
            </div>
          </div>

          <div className="settings-form-row">
            <div className="settings-pref-text">
              <label className="settings-pref-label" htmlFor={`${baseId}-desc`}>
                {t("field.description")}
              </label>
              <p className="hint-text">{t("field.descriptionHint")}</p>
            </div>
            <div className="settings-form-control">
              <input
                id={`${baseId}-desc`}
                className="field-input"
                value={form.description}
                onChange={(e) => set("description", e.target.value)}
              />
            </div>
          </div>

          <div className="settings-form-row">
            <div className="settings-pref-text">
              <label className="settings-pref-label" htmlFor={`${baseId}-logo`}>
                {t("field.logo")}
              </label>
              <p className="hint-text">{t("field.logoHint")}</p>
            </div>
            <div className="settings-form-control settings-logo-control">
              <span className="settings-logo-thumb" aria-hidden="true">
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
              </span>
              <input
                id={`${baseId}-logo`}
                className="field-input"
                value={form.logo}
                onChange={(e) => set("logo", e.target.value)}
                placeholder="/logo.svg"
              />
            </div>
          </div>

          <div className="settings-card-footer">
            <button type="button" className="btn primary" disabled={busy || !form.name.trim()} onClick={save}>
              {tc("save")}
            </button>
            {saved && (
              <span className="settings-status ok" role="status" aria-live="polite">
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <polyline points="20 6 9 17 4 12" />
                </svg>
                {t("savedHint")}
              </span>
            )}
          </div>
        </>
      )}
    </div>
  );
}

function PaletteSample({ colors }: { colors: ThemeColors }) {
  const t = useTranslations("workspace");
  const f = useFormatter();
  const contrast = contrastRatio(colors.link, colors.panel);
  return <figure className="palette-sample" style={Object.fromEntries(THEME_COLOR_KEYS.map(k => [`--sample-${k}`, colors[k]])) as CSSProperties}>
    <div className="palette-surface" aria-hidden="true">
      <span>{t("previewLink")}</span>
      <div className="palette-bars"><i /><i /><i /></div>
    </div>
    <figcaption>{t("colorPreview")} · {t("linkContrast", { ratio: f.number(contrast, { maximumFractionDigits: 2 }) })}
      {contrast < 4.5 && <small>{t("lowContrast")}</small>}
    </figcaption>
  </figure>;
}

/** Combined Theme settings section (Corporate Design, Brand Identity, Brand Colors). */
export function DesignSection() {
  const router = useRouter();
  const t = useTranslations("settings.design");
  const tErr = useTranslations("settings.loadError");
  const tc = useTranslations("common");
  const baseId = useId();
  const [draft, setDraft] = useState<ThemeConfig | null>(null);
  const [defaults, setDefaults] = useState<ThemeConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<SettingsFetchError | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const timerRef = useRef<number | null>(null);
  const reqIdRef = useRef(0);

  const load = useCallback(async () => {
    const reqId = ++reqIdRef.current;
    setLoading(true);
    try {
      const d = await fetchSettingsJson<ThemeApiShape>("/api/admin/settings/theme");
      if (reqId !== reqIdRef.current) return;
      setDraft(d.theme);
      setDefaults(d.defaults);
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

  function setColor(side: "light" | "dark", key: ThemeColorKey, value: string) {
    setSaved(false);
    setDraft((th) => (th ? { ...th, [side]: { ...th[side], [key]: value } } : th));
  }

  async function save() {
    if (!draft) return;
    setError(null);
    setSaved(false);
    setBusy(true);
    try {
      await fetchSettingsJson("/api/admin/settings/theme", {
        method: "PUT",
        body: JSON.stringify({ light: draft.light, dark: draft.dark }),
      });
      router.refresh();
      setSaved(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        setSaved(false);
      }, 2800);
    } catch (e) {
      setError(formatSettingsError(e, tErr("actionFailed")));
    } finally {
      setBusy(false);
    }
  }

  function reset() {
    if (!defaults) return;
    setSaved(false);
    setDraft(clone(defaults));
  }

  const column = (side: "light" | "dark", title: string) => (
    <div className="settings-color-col">
      <div className="settings-subhead">{title}</div>
      {draft && <PaletteSample colors={draft[side]} />}
      {draft &&
        THEME_COLOR_KEYS.map((key) => {
          const inputId = `${baseId}-${side}-${key}`;
          return (
            <div key={inputId} className="color-row">
              <label htmlFor={inputId}>
                <span>{t(`colorLabels.${key}`)}</span>
                <em className="mono">{draft[side][key]}</em>
              </label>
              <input
                id={inputId}
                type="color"
                value={draft[side][key]}
                onChange={(e) => setColor(side, key, e.target.value)}
              />
            </div>
          );
        })}
    </div>
  );

  return (
    <section className="settings-section">
      <DesignPicker />
      <BrandIdentityCard />

      <div className="admin-card">
        <div className="settings-card-header-stack">
          <h3 className="card-title">{t("colorsTitle")}</h3>
          <p className="hint-text">{t("hint")}</p>
        </div>

        {error && (
          <p className="settings-alert error" role="alert">
            {error}
          </p>
        )}

        {!draft && loadError ? (
          <SettingsLoadError error={loadError} onRetry={() => void load()} retrying={loading} />
        ) : !draft ? (
          <p className="empty-text">{tc("loading")}</p>
        ) : (
          <>
            <div className="settings-color-grid">
              {column("light", t("light"))}
              {column("dark", t("dark"))}
            </div>

            <div className="settings-card-footer">
              <button type="button" className="btn primary" disabled={busy} onClick={save}>
                {tc("save")}
              </button>
              <button type="button" className="btn" disabled={busy} onClick={reset}>
                {tc("reset")}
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
          </>
        )}
      </div>
    </section>
  );
}
