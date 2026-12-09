"use client";

import { useEffect, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { CockpitMark } from "@/components/CockpitMark";
import type { OverviewStats } from "@/app/api/admin/stats/route";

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
    fetch("/api/admin/stats")
      .then((r) => r.json())
      .then((d) => {
        if (!cancelled && !d?.error) setStats(d as OverviewStats);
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
      <div className="admin-card about-panel">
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
          <span className="about-name">{brandName}</span>
          {appVersion && <span className="about-tag">{t("version")} {appVersion}</span>}
        </div>
        <p className="about-desc">{t("text")}</p>

        <div className="card-title">{t("stackTitle")}</div>
        <ul className="about-list">
          {STACK_KEYS.map((k) => (
            <li key={k}>{t(`stack.${k}`)}</li>
          ))}
        </ul>
        <p className="about-copyright">{copyright}</p>
      </div>

      <div className="admin-card about-panel">
        <div className="card-title">{t("buildTitle")}</div>
        <table className="license-table">
          <tbody>
            <tr>
              <td className="license-name">{t("version")}</td>
              <td className="mono">{appVersion ?? "–"}</td>
            </tr>
            <tr>
              <td className="license-name">{t("instanceStarted")}</td>
              <td className="mono">{startedAt ? fmt(startedAt) : "–"}</td>
            </tr>
            <tr>
              <td className="license-name">{t("source")}</td>
              <td>
                {repoUrl ? (
                  <a className="about-link" href={repoUrl} target="_blank" rel="noreferrer">
                    {repoUrl}
                  </a>
                ) : (
                  <span className="muted">{t("notConfigured")}</span>
                )}
              </td>
            </tr>
            <tr>
              <td className="license-name">{t("docs")}</td>
              <td>
                <a className="about-link" href="/api/v1/docs" target="_blank" rel="noreferrer">
                  /api/v1/docs
                </a>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <div className="admin-card about-panel">
        <div className="card-title">{t("licenseTitle")}</div>
        <table className="license-table">
          <tbody>
            {Object.keys(LICENSE_VALUES).map((k) => (
              <tr key={k}>
                <td className="license-name">{t(`licenses.${k}`)}</td>
                <td className="mono">{LICENSE_VALUES[k]}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
