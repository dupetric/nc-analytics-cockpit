"use client";

import { forwardRef, useLayoutEffect, useRef, useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { ThemeToggle } from "@/components/ThemeToggle";

/** The cockpit sections (in-page on `/`) and the three Analyze areas. */
export const COCKPIT_SECTIONS = ["lage", "handlung", "fluss", "team"] as const;
export type CockpitSection = (typeof COCKPIT_SECTIONS)[number];
export type AnalyzeArea = "sourceData" | "reports" | "dashboards";

const ANALYZE: { id: AnalyzeArea; href: string }[] = [
  { id: "sourceData", href: "/data" },
  { id: "reports", href: "/reports" },
  { id: "dashboards", href: "/dashboards" },
];

/** Padding box of an entry, relative to the nav (the bubble's coordinate space). */
type Glow = { left: number; top: number; width: number; height: number };

/**
 * The id of the highlighted entry of the last mounted SideNav instance. The
 * module state survives client-side navigation: each Analyze area has its own
 * layout, so navigating between areas mounts a fresh instance. Remembering the
 * old key lets the new instance start its highlight bubble where the old one
 * sat and glide it over to the new entry – across the page transition.
 */
let lastActiveKey: string | null = null;

function measure(items: Map<string, HTMLAnchorElement>, nav: HTMLElement | null, key: string): Glow | null {
  const el = items.get(key);
  if (!el || !nav) return null;
  const r = el.getBoundingClientRect();
  const n = nav.getBoundingClientRect();
  return { left: r.left - n.left, top: r.top - n.top, width: r.width, height: r.height };
}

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
 *
 * The highlight of the active entry is a single bubble (`.nav-glow`) that
 * glides to the next entry instead of appearing there – same recipe as the
 * `.pill` of the segmented controls.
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
  const innerNavRef = useRef<HTMLElement | null>(null);
  const itemRefs = useRef(new Map<string, HTMLAnchorElement>());
  const [glow, setGlow] = useState<Glow | null>(null);
  const pending = useRef<Array<{ raf: number; timer: number }>>([]);

  // The forwarded ref (bar-height measurement) and our own (bubble coordinates).
  const attachNav = (el: HTMLElement | null) => {
    innerNavRef.current = el;
    if (typeof navRef === "function") navRef(el);
    else if (navRef) navRef.current = el;
  };
  const setItemRef = (key: string) => (el: HTMLAnchorElement | null) => {
    if (el) itemRefs.current.set(key, el);
    else itemRefs.current.delete(key);
  };

  // Place – or slide – the highlight bubble whenever the active entry changes.
  // `lastActiveKey` is only updated once the move has completed (or on snap):
  // React StrictMode (dev) double-invokes this effect, and consuming the
  // hand-off during setup would make the second run snap instead of glide.
  // The setTimeout is the fallback for occluded tabs, where
  // requestAnimationFrame does not fire at all.
  useLayoutEffect(() => {
    const cancel = () => {
      pending.current.forEach((h) => {
        cancelAnimationFrame(h.raf);
        clearTimeout(h.timer);
      });
      pending.current = [];
    };
    cancel();
    const key = active ?? null;
    if (!key) {
      lastActiveKey = null;
      setGlow(null);
      return cancel;
    }
    const target = measure(itemRefs.current, innerNavRef.current, key);
    if (!target) return cancel;
    const fromKey = lastActiveKey;
    if (fromKey && fromKey !== key) {
      const from = measure(itemRefs.current, innerNavRef.current, fromKey);
      if (from) {
        // First paint the bubble where the old highlight sat, then let it move
        // on the next frame – the CSS transition does the gliding.
        setGlow(from);
        let done = false;
        const fire = () => {
          if (done) return;
          done = true;
          lastActiveKey = key;
          setGlow(target);
        };
        pending.current.push({ raf: requestAnimationFrame(fire), timer: window.setTimeout(fire, 120) });
        return cancel;
      }
    }
    lastActiveKey = key;
    setGlow(target);
    return cancel;
  }, [active]);

  // Keep the bubble glued to its entry: wrap, resize and font load change
  // widths – and the entry can also MOVE without being resized (the bar wraps
  // to more lines when a page scrollbar appears), hence the nav itself is
  // observed as well.
  useLayoutEffect(() => {
    if (!active) return;
    const el = itemRefs.current.get(active);
    const nav = innerNavRef.current;
    if (!el || !nav || typeof ResizeObserver === "undefined") return;
    const reposition = () => {
      const target = measure(itemRefs.current, nav, active);
      if (!target) return;
      setGlow((prev) =>
        prev && prev.left === target.left && prev.top === target.top && prev.width === target.width && prev.height === target.height ? prev : target,
      );
    };
    const ro = new ResizeObserver(reposition);
    ro.observe(el);
    ro.observe(nav);
    let dead = false;
    void document.fonts.ready.then(() => {
      if (!dead) reposition();
    });
    return () => {
      dead = true;
      ro.disconnect();
    };
  }, [active]);

  return (
    <nav className={`side${glow ? " glow-ready" : ""}`} aria-label="Bereiche" ref={attachNav}>
      {glow && (
        <span className="nav-glow" aria-hidden="true" style={{ left: glow.left, top: glow.top, width: glow.width, height: glow.height }} />
      )}
      <div className="brand">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={brandLogo} alt="" />
        <div>
          <b>{brandName}</b>
        </div>
      </div>
      <div className="nav-group">
        {COCKPIT_SECTIONS.map((id) => (
          <Link
            key={id}
            ref={setItemRef(id)}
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
        {ANALYZE.map((a) => (
          <Link key={a.id} ref={setItemRef(a.id)} className={`nav-item${active === a.id ? " active" : ""}`} href={a.href} aria-current={active === a.id ? "page" : undefined}>
            {t(a.id)}
          </Link>
        ))}
      </div>
      <div className="navfoot">
        <ThemeToggle />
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
