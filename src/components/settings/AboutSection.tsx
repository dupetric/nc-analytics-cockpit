"use client";

import { useEffect, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { CockpitMark } from "@/components/CockpitMark";
import type { OverviewStats } from "@/app/api/admin/stats/route";
import { fetchSettingsJson } from "./api";

const LICENSE_VALUES: Record<string, string> = {
  next: "MIT",
  react: "MIT",
  echarts: "Apache-2.0",
  postgres: "PostgreSQL-Lizenz",
  mcp: "MIT",
};

const STACK_KEYS = ["next", "react", "postgres", "llm", "mcp"] as const;

type Props = { brandName?: string; brandLogo?: string; repoUrl?: string };

export function AboutSection({ brandName = "Analytics Cockpit", brandLogo = "/logo.svg", repoUrl }: Props) {
  const t = useTranslations("settings.about");
  const locale = useLocale();
  const [stats, setStats] = useState<OverviewStats | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetchSettingsJson<OverviewStats>("/api/admin/stats")
      .then((d) => {
        if (!cancelled) setStats(d);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const appVersion = stats?.versions.app;
  const startedAt = stats ? new Date(Date.now() - stats.system.uptimeHours * 3_600_000) : null;
  const fmt = (d: Date) =>
    new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(d);
  const copyright = `© ${new Date().getFullYear()} ${brandName}`.trim();

  return (
    <section className="settings-section">
      <div className="admin-card">
        <div className="about-brand">
          {brandLogo === "/logo.svg" ? (
            <>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={brandLogo} alt="" className="about-logo brand-mark-cube" />
              <CockpitMark className="about-logo brand-mark-anexia" />
            </>
          ) : (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={brandLogo} alt="" className="about-logo" />
          )}
          <h3 className="about-name">{brandName}</h3>
          {appVersion && <span className="pill-tag brand">{t("version")} {appVersion}</span>}
        </div>
        <p className="about-desc">{t("text")}</p>

        <dl className="settings-kv">
          <div className="settings-kv-row">
            <dt>{t("version")}</dt>
            <dd className="mono">{appVersion ?? "–"}</dd>
          </div>
          <div className="settings-kv-row">
            <dt>{t("instanceStarted")}</dt>
            <dd className="mono">{startedAt ? fmt(startedAt) : "–"}</dd>
          </div>
          <div className="settings-kv-row">
            <dt>{t("source")}</dt>
            <dd>
              {repoUrl ? (
                <a className="about-link" href={repoUrl} target="_blank" rel="noreferrer">
                  {repoUrl}
                </a>
              ) : (
                <span className="muted">{t("notConfigured")}</span>
              )}
            </dd>
          </div>
          <div className="settings-kv-row">
            <dt>{t("docs")}</dt>
            <dd>
              <a className="about-link" href="/api/v1/docs" target="_blank" rel="noreferrer">
                /api/v1/docs
              </a>
            </dd>
          </div>
        </dl>

        <p className="about-copyright">{copyright}</p>
      </div>

      <div className="admin-card">
        <h3 className="card-title">{t("licenseTitle")}</h3>
        <div className="settings-chip-list">
          {STACK_KEYS.map((k) => (
            <span key={k} className="pill-tag">
              {t(`stack.${k}`)}
            </span>
          ))}
        </div>
        <dl className="settings-kv">
          {Object.keys(LICENSE_VALUES).map((k) => (
            <div key={k} className="settings-kv-row">
              <dt>{t(`licenses.${k}`)}</dt>
              <dd className="mono">{LICENSE_VALUES[k]}</dd>
            </div>
          ))}
        </dl>
      </div>
    </section>
  );
}
