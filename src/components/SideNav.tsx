"use client";

import { forwardRef } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";

export type SideNavItem = {
  id: string;
  href: string;
  /** Optionaler Anzeigename; ohne expliziten Label wird aus der `nav`-Namespace übersetzt. */
  label?: string;
  /** Highlight as the current location (active style + aria-current). */
  active?: boolean;
  /** Extra spacing below the section entries (like the dashboard "Reports" page entry). */
  navto?: boolean;
  /** Optional click handler (dashboard section anchors: smooth scroll + flash). */
  onClick?: () => void;
};

/**
 * Shared side navigation – the SAME menu on the dashboard (Startscreen) and in
 * the reports area. Only the items differ: the dashboard links to in-page
 * sections (`#id` + smooth scroll), the reports area links to pages
 * (`/` and `/#id`). Labels are translated centrally via the `nav` namespace
 * (item ids `lage|handlung|fluss|team` → `sections.*`, `reports` → `reports`),
 * so the two callers can't drift apart in wording, language or entries.
 * The brand (name/sub/logo) is whitelabel-able, exactly like the dashboard nav.
 *
 * The `ref` points at the `<nav>` element – the dashboard uses it to measure
 * the mobile menu height for anchor offsets.
 */
export const SideNav = forwardRef<
  HTMLElement,
  {
    brandName?: string;
    brandSub?: string;
    brandLogo?: string;
    items: SideNavItem[];
  }
>(function SideNav(
  { brandName = "Analytics Cockpit", brandSub = "Cockpit", brandLogo = "/logo.svg", items },
  navRef,
) {
  const t = useTranslations("nav");
  return (
    <nav className="side" aria-label="Bereiche" ref={navRef}>
      <div className="brand">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={brandLogo} alt="" />
        <div>
          <b>{brandName}</b>
          <small>{brandSub}</small>
        </div>
      </div>
      <div className="nav-group">
        <div className="nav-group-label">{t("group")}</div>
        {items.map((it) => (
          <Link
            key={it.id}
            className={`nav-item${it.active ? " active" : ""}${it.navto ? " navto" : ""}`}
            href={it.href}
            aria-current={it.active ? "location" : undefined}
            onClick={it.onClick}
          >
            {it.label ?? (it.id === "reports" ? t("reports") : t(`sections.${it.id}`))}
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
