"use client";

import { forwardRef, useLayoutEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";
import { GlobalSearch } from "@/components/GlobalSearch";
import { ThemeToggle } from "@/components/ThemeToggle";
import { AnexiaSymbol } from "@/components/AnexiaSymbol";

/** The start page ("Home") and the three Analyze areas. */
export type AnalyzeArea = "sourceData" | "reports" | "dashboards";
export type NavKey = "home" | AnalyzeArea;

/** The default brand mark: the cube of the Reports page, drawn in the title color of the theme. */
const DEFAULT_LOGO = "/logo.svg";
function CubeMark() {
  return (
    <svg className="brand-mark brand-mark-cube" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16zM3.27 6.96 12 12.01l8.73-5.05M12 22.08V12" />
    </svg>
  );
}

const ANALYZE: { id: AnalyzeArea; href: string }[] = [
  { id: "sourceData", href: "/data" },
  { id: "reports", href: "/reports" },
  { id: "dashboards", href: "/dashboards" },
];

/** Padding box of an entry, relative to the nav (the bubble's coordinate space). */
type Glow = { left: number; top: number; width: number; height: number };

/**
 * The id of the highlighted entry of the last mounted SideNav instance. The
 * module state survives client-side navigation: the Analyze areas share one
 * SideNav instance (route group), but the start page has its own. Remembering
 * the old key lets an instance start its highlight bubble where the previous
 * one sat and glide it over to the new entry – across the page transition.
 */
let lastActiveKey: string | null = null;

/** The menu entry of a pathname: `/` is Home, then the Analyze areas; else null. */
function keyFromPathname(pathname: string): NavKey | null {
  if (pathname === "/") return "home";
  if (pathname === "/data" || pathname.startsWith("/data/")) return "sourceData";
  if (pathname === "/reports" || pathname.startsWith("/reports/")) return "reports";
  if (pathname === "/dashboards" || pathname.startsWith("/dashboards/")) return "dashboards";
  return null;
}

function measure(items: Map<string, HTMLAnchorElement>, nav: HTMLElement | null, key: string): Glow | null {
  const el = items.get(key);
  if (!el || !nav) return null;
  const r = el.getBoundingClientRect();
  const n = nav.getBoundingClientRect();
  return { left: r.left - n.left, top: r.top - n.top, width: r.width, height: r.height };
}

/**
 * The one menu of the app, the same on every page: a sticky, horizontal top
 * bar (brand and the groups on the left, the search in the middle,
 * settings/logout on the right).
 *
 * - "Home": the start page (the brand links there too).
 * - "Analyze": Source Data (sources and cubes), Reports (analyses built on a
 *   cube) and Dashboards (saved reports arranged on one page) – the same three
 *   steps, in the same order, as in eazyBI.
 *
 * `active` marks the current place; when it is omitted it is derived from the
 * URL. The `ref` points at the `<nav>` element; the start page uses it to
 * measure the bar height for anchor offsets.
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
    active?: NavKey;
  }
>(function SideNav({ brandName = "Analytics Cockpit", brandLogo = DEFAULT_LOGO, active }, navRef) {
  const t = useTranslations("nav");
  const innerNavRef = useRef<HTMLElement | null>(null);
  const itemRefs = useRef(new Map<string, HTMLAnchorElement>());
  const [glow, setGlow] = useState<Glow | null>(null);
  const pending = useRef<Array<{ raf: number; timer: number }>>([]);

  // Without an explicit prop (the Analyze areas) the highlight follows the
  // URL; the start page passes its section key explicitly and wins.
  const pathname = usePathname();
  // The entry just clicked: the bubble glides there at once, while the next
  // page is still loading, instead of waiting for the URL to change.
  const [clicked, setClicked] = useState<{ key: NavKey; from: string } | null>(null);
  const pendingKey = clicked && clicked.from === pathname ? clicked.key : null;
  const activeKey = pendingKey ?? active ?? keyFromPathname(pathname) ?? null;
  const onPick = (key: NavKey) => () => setClicked({ key, from: pathname });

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
    const key = activeKey;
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
  }, [activeKey]);

  // Keep the bubble glued to its entry: wrap, resize and font load change
  // widths – and the entry can also MOVE without being resized (the bar wraps
  // to more lines when a page scrollbar appears), hence the nav itself is
  // observed as well.
  useLayoutEffect(() => {
    if (!activeKey) return;
    const el = itemRefs.current.get(activeKey);
    const nav = innerNavRef.current;
    if (!el || !nav || typeof ResizeObserver === "undefined") return;
    const reposition = () => {
      const target = measure(itemRefs.current, nav, activeKey);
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
  }, [activeKey]);

  return (
    <nav className={`side${glow ? " glow-ready" : ""}`} aria-label="Bereiche" ref={attachNav}>
      {glow && (
        <span className="nav-glow" aria-hidden="true" style={{ transform: `translate(${glow.left}px, ${glow.top}px)`, width: glow.width, height: glow.height }} />
      )}
      {/* the brand leads home, like the "Home" entry; a custom logo (branding settings) stays an image */}
      <Link className="brand" href="/" title={t("home")}>
        {brandLogo === DEFAULT_LOGO ? (
          <>
            {/* the design decides which mark shows (globals.css, [data-design]) */}
            <CubeMark />
            <AnexiaSymbol className="brand-mark brand-mark-anexia" />
          </>
        ) : (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={brandLogo} alt="" />
        )}
        <b>{brandName}</b>
      </Link>
      <div className="nav-group">
        <Link ref={setItemRef("home")} className={`nav-item${activeKey === "home" ? " active" : ""}`} href="/" onClick={onPick("home")} aria-current={activeKey === "home" ? "page" : undefined}>
          {t("home")}
        </Link>
        {ANALYZE.map((a) => (
          <Link key={a.id} ref={setItemRef(a.id)} className={`nav-item${activeKey === a.id ? " active" : ""}`} href={a.href} onClick={onPick(a.id)} aria-current={activeKey === a.id ? "page" : undefined}>
            {t(a.id)}
          </Link>
        ))}
      </div>
      <GlobalSearch />
      <div className="navfoot">
        <ThemeToggle />
        <a className="navfoot-item" href="/settings" title={t("settings")}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
          </svg>
          <span className="navfoot-label">{t("settings")}</span>
        </a>
        <form className="navfoot-form" method="post" action="/api/auth/logout">
          <button className="navfoot-item" type="submit" title={t("logout")}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
              <polyline points="16 17 21 12 16 7" />
              <line x1="21" y1="12" x2="9" y2="12" />
            </svg>
            <span className="navfoot-label">{t("logout")}</span>
          </button>
        </form>
      </div>
    </nav>
  );
});
