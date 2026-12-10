"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { LocaleSwitcher } from "@/components/LocaleSwitcher";
import { ThemeToggle } from "@/components/ThemeToggle";
import { PREVIEW_COOKIE, VIEW_COOKIE } from "@/lib/dashboard/browse";
import { RANGES, type Range } from "@/lib/ranges";
import {
  readCookie,
  readDefaultRange,
  readReportsView,
  writeCookie,
  writeDefaultRange,
  writeReportsView,
  type ListView,
} from "@/lib/user-prefs";

/**
 * Personal appearance and workspace preferences.
 * Every control here is backed by an existing client-side preference
 * (locale cookie, theme localStorage, dashboard view/preview cookies,
 * reports view localStorage, start-page default range localStorage).
 */
export function UserSettingsSection() {
  const t = useTranslations("settings.user");
  const tc = useTranslations("common");
  const tRange = useTranslations("dashboard.range");

  const [defaultRange, setDefaultRange] = useState<Range>("day");
  const [dashboardsView, setDashboardsView] = useState<ListView>("grid");
  const [dashboardsPreview, setDashboardsPreview] = useState(true);
  const [reportsView, setReportsView] = useState<ListView>("list");
  const [saved, setSaved] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    setDefaultRange(readDefaultRange());
    setDashboardsView(readCookie(VIEW_COOKIE) === "list" ? "list" : "grid");
    setDashboardsPreview(readCookie(PREVIEW_COOKIE) !== "off");
    setReportsView(readReportsView());
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  function markSaved() {
    setSaved(true);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setSaved(false);
    }, 2200);
  }

  function chooseRange(next: Range) {
    setDefaultRange(next);
    writeDefaultRange(next);
    markSaved();
  }

  function chooseDashboardsView(next: ListView) {
    setDashboardsView(next);
    writeCookie(VIEW_COOKIE, next);
    markSaved();
  }

  function toggleDashboardsPreview(next: boolean) {
    setDashboardsPreview(next);
    writeCookie(PREVIEW_COOKIE, next ? "on" : "off");
    markSaved();
  }

  function chooseReportsView(next: ListView) {
    setReportsView(next);
    writeReportsView(next);
    markSaved();
  }

  return (
    <section className="settings-section">
      <div className="admin-card">
        <h3 className="card-title">{t("appearanceTitle")}</h3>

        <div className="settings-pref-row">
          <div className="settings-pref-text">
            <div className="settings-pref-label">{t("language")}</div>
            <p className="hint-text">{t("languageHint")}</p>
          </div>
          <LocaleSwitcher />
        </div>

        <div className="settings-pref-row">
          <div className="settings-pref-text">
            <div className="settings-pref-label">{t("theme")}</div>
            <p className="hint-text">{t("themeHint")}</p>
          </div>
          <ThemeToggle />
        </div>
      </div>

      <div className="admin-card">
        <div className="settings-card-head">
          <h3 className="card-title">{t("workspaceTitle")}</h3>
          {saved && (
            <span className="settings-status ok" role="status" aria-live="polite">
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <polyline points="20 6 9 17 4 12" />
              </svg>
              {tc("saved")}
            </span>
          )}
        </div>

        <div className="settings-pref-row">
          <div className="settings-pref-text">
            <div className="settings-pref-label">{t("defaultRange")}</div>
            <p className="hint-text">{t("defaultRangeHint")}</p>
          </div>
          <div className="locale-switch" role="group" aria-label={t("defaultRange")}>
            {RANGES.map((r) => (
              <button
                key={r}
                type="button"
                className={defaultRange === r ? "on" : undefined}
                aria-pressed={defaultRange === r}
                onClick={() => chooseRange(r)}
              >
                {tRange(r)}
              </button>
            ))}
          </div>
        </div>

        <div className="settings-pref-row">
          <div className="settings-pref-text">
            <div className="settings-pref-label">{t("dashboardsView")}</div>
            <p className="hint-text">{t("dashboardsViewHint")}</p>
          </div>
          <div className="locale-switch" role="group" aria-label={t("dashboardsView")}>
            <button
              type="button"
              className={dashboardsView === "grid" ? "on" : undefined}
              aria-pressed={dashboardsView === "grid"}
              onClick={() => chooseDashboardsView("grid")}
            >
              {t("views.grid")}
            </button>
            <button
              type="button"
              className={dashboardsView === "list" ? "on" : undefined}
              aria-pressed={dashboardsView === "list"}
              onClick={() => chooseDashboardsView("list")}
            >
              {t("views.list")}
            </button>
          </div>
        </div>

        <div className="settings-pref-row">
          <div className="settings-pref-text">
            <label className="settings-pref-label" htmlFor="pref-dashboards-preview">
              {t("dashboardsPreview")}
            </label>
            <p className="hint-text">{t("dashboardsPreviewHint")}</p>
          </div>
          <label className="switch">
            <input
              id="pref-dashboards-preview"
              type="checkbox"
              role="switch"
              checked={dashboardsPreview}
              onChange={(e) => toggleDashboardsPreview(e.target.checked)}
            />
            <span className="track" />
          </label>
        </div>

        <div className="settings-pref-row">
          <div className="settings-pref-text">
            <div className="settings-pref-label">{t("reportsView")}</div>
            <p className="hint-text">{t("reportsViewHint")}</p>
          </div>
          <div className="locale-switch" role="group" aria-label={t("reportsView")}>
            <button
              type="button"
              className={reportsView === "list" ? "on" : undefined}
              aria-pressed={reportsView === "list"}
              onClick={() => chooseReportsView("list")}
            >
              {t("views.list")}
            </button>
            <button
              type="button"
              className={reportsView === "grid" ? "on" : undefined}
              aria-pressed={reportsView === "grid"}
              onClick={() => chooseReportsView("grid")}
            >
              {t("views.grid")}
            </button>
          </div>
        </div>

        <p className="hint-text">{t("browserStoredHint")}</p>
      </div>
    </section>
  );
}
