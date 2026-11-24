"use client";

import { forwardRef } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";

/** The cockpit sections (in-page on `/`) and the three Analyze areas. */
export const COCKPIT_SECTIONS = ["lage", "handlung", "fluss", "team"] as const;
export type CockpitSection = (typeof COCKPIT_SECTIONS)[number];
export type AnalyzeArea = "sourceData" | "reports" | "dashboards";

const ANALYZE: { id: AnalyzeArea; href: string }[] = [
  { id: "sourceData", href: "/data" },
  { id: "reports", href: "/reports" },
  { id: "dashboards", href: "/dashboards" },
];

/**
 * The one menu of the app, the same on every page: a sticky, horizontal top
 * bar (brand on the left, the groups in the middle, settings/logout on the
 * right).
 *
 * - "Cockpit": the sections of the start page.
 * - "Analyze": Source Data (sources and cubes), Reports (analyses built on a
 *   cube) and Dashboards (saved reports arranged on one page) – the same three
 *   steps, in the same order, as in eazyBI.
 *
 * On the start page the cockpit entries scroll to their section (`onSection`);
 * everywhere else they link to it. `active` marks the current place. The `ref`
 * points at the `<nav>` element; the start page uses it to measure the bar
 * height for anchor offsets.
 */
export const SideNav = forwardRef<
  HTMLElement,
  {
    brandName?: string;
    brandLogo?: string;
    active?: CockpitSection | AnalyzeArea;
    /** Start page only: handle a click on a cockpit section in place. */
    onSection?: (id: CockpitSection) => void;
  }
>(function SideNav({ brandName = "Analytics Cockpit", brandLogo = "/logo.svg", active, onSection }, navRef) {
  const t = useTranslations("nav");
  return (
    <nav className="side" aria-label="Bereiche" ref={navRef}>
      <div className="brand">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={brandLogo} alt="" />
        <div>
          <b>{brandName}</b>
        </div>
      </div>
      <div className="nav-group">
        <div className="nav-group-label">{t("group")}</div>
        {COCKPIT_SECTIONS.map((id) => (
          <Link
            key={id}
            className={`nav-item${active === id ? " active" : ""}`}
            href={onSection ? `#${id}` : id === "lage" ? "/" : `/#${id}`}
            aria-current={active === id ? "location" : undefined}
            onClick={onSection ? () => onSection(id) : undefined}
          >
            {t(`sections.${id}`)}
          </Link>
        ))}
      </div>
      <div className="nav-group">
        <div className="nav-group-label">{t("analyze")}</div>
        {ANALYZE.map((a) => (
          <Link key={a.id} className={`nav-item${active === a.id ? " active" : ""}`} href={a.href} aria-current={active === a.id ? "page" : undefined}>
            {t(a.id)}
          </Link>
        ))}
      </div>
      <div className="navfoot">
        <a className="navfoot-item" href="/settings">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
          </svg>
          {t("settings")}
        </a>
        <form className="navfoot-form" method="post" action="/api/auth/logout">
          <button className="navfoot-item" type="submit">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
              <polyline points="16 17 21 12 16 7" />
              <line x1="21" y1="12" x2="9" y2="12" />
            </svg>
            {t("logout")}
          </button>
        </form>
      </div>
    </nav>
  );
});
