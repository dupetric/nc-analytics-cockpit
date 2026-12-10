"use client";

import { forwardRef, useLayoutEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";
import { GlobalSearch } from "@/components/GlobalSearch";
import { UserMenu } from "@/components/UserMenu";
import { CockpitMark } from "@/components/CockpitMark";
import { prefersReducedMotion } from "@/components/motion";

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

/** Box of an entry inside `.nav-group` (independent of horizontal scroll). */
type Glow = { x: number; y: number; w: number; h: number };

/**
 * The id of the highlighted entry of the last mounted SideNav instance. The
 * module state survives client-side navigation if SideNav remounts, letting
 * the highlight glide from the previous entry across the transition.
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

function measureItem(items: Map<string, HTMLAnchorElement>, key: string): Glow | null {
  const el = items.get(key);
  if (!el) return null;
  return { x: el.offsetLeft, y: el.offsetTop, w: el.offsetWidth, h: el.offsetHeight };
}

/** Visual box of the highlight in `.nav-group` content coordinates (handles mid-flight retargeting). */
function measureVisual(glow: HTMLElement, group: HTMLElement): Glow {
  const g = glow.getBoundingClientRect();
  const c = group.getBoundingClientRect();
  return {
    x: g.left - c.left - group.clientLeft + group.scrollLeft,
    y: g.top - c.top - group.clientTop + group.scrollTop,
    w: g.width,
    h: g.height,
  };
}

/** Read the shared motion tokens from CSS so JS and CSS transitions stay in lockstep. */
function readMoveTiming(el: HTMLElement): { duration: number; easing: string } {
  const cs = getComputedStyle(el);
  const raw = cs.getPropertyValue("--dur-move").trim();
  const parsed = raw.endsWith("ms") ? parseFloat(raw) : raw.endsWith("s") ? parseFloat(raw) * 1000 : NaN;
  const duration = Number.isFinite(parsed) && parsed > 0 ? parsed : 320;
  const easing = cs.getPropertyValue("--ease-move").trim() || "cubic-bezier(0.32, 0.72, 0, 1)";
  return { duration, easing };
}

function applyGlow(el: HTMLElement, r: Glow) {
  el.style.width = `${r.w}px`;
  el.style.height = `${r.h}px`;
  el.style.transform = `translate3d(${r.x}px, ${r.y}px, 0)`;
}

function rectsClose(a: Glow, b: Glow): boolean {
  return Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) < 0.5 && Math.abs(a.w - b.w) < 0.5 && Math.abs(a.h - b.h) < 0.5;
}

/**
 * The one menu of the app, the same on every page: a sticky, horizontal top
 * bar (brand and the groups on the left, the search and user menu on the right).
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
 * The highlight of the active entry is a single surface (`.nav-glow`) inside
 * `.nav-group` that glides to the next entry using compositor-only `transform`
 * (FLIP via Web Animations API), so position and width stay in lockstep,
 * resize snaps without lag, and horizontal scrolling on small screens carries
 * the highlight along naturally.
 */
export const SideNav = forwardRef<
  HTMLElement,
  {
    brandName?: string;
    brandLogo?: string;
    active?: NavKey;
    navLoading?: boolean;
  }
>(function SideNav({ brandName = "Analytics Cockpit", brandLogo = DEFAULT_LOGO, active, navLoading = false }, navRef) {
  const t = useTranslations("nav");
  const groupRef = useRef<HTMLDivElement | null>(null);
  const glowRef = useRef<HTMLSpanElement | null>(null);
  const itemRefs = useRef(new Map<string, HTMLAnchorElement>());
  const animRef = useRef<Animation | null>(null);
  const placedRef = useRef(false);
  const interruptedRef = useRef<Glow | null>(null);
  const [glowReady, setGlowReady] = useState(false);

  // Without an explicit prop (the Analyze areas) the highlight follows the
  // URL; the start page passes its section key explicitly and wins.
  const pathname = usePathname();
  // The entry just clicked: the highlight glides there at once, while the next
  // page is still loading, instead of waiting for the URL to change.
  const [clicked, setClicked] = useState<{ key: NavKey; from: string } | null>(null);
  const pendingKey = clicked && clicked.from === pathname ? clicked.key : null;
  const activeKey = pendingKey ?? active ?? keyFromPathname(pathname) ?? null;
  const onPick = (key: NavKey) => () => setClicked({ key, from: pathname });

  const setItemRef = (key: string) => (el: HTMLAnchorElement | null) => {
    if (el) itemRefs.current.set(key, el);
    else itemRefs.current.delete(key);
  };

  // Place – or glide – the highlight surface whenever the active entry changes.
  // Uses pure-transform FLIP (translate3d + scale) so width changes never
  // trigger layout or desync from horizontal translation.
  useLayoutEffect(() => {
    const glow = glowRef.current;
    const group = groupRef.current;
    if (!glow || !group) return;

    if (!activeKey) {
      animRef.current?.cancel();
      animRef.current = null;
      interruptedRef.current = null;
      placedRef.current = false;
      lastActiveKey = null;
      glow.style.width = "";
      glow.style.height = "";
      glow.style.transform = "";
      setGlowReady(false);
      return;
    }

    const target = measureItem(itemRefs.current, activeKey);
    if (!target) return;

    const interrupted = interruptedRef.current;
    interruptedRef.current = null;

    let from: Glow | null = null;
    if (interrupted) {
      from = interrupted;
    } else if (placedRef.current) {
      from = measureVisual(glow, group);
    } else if (lastActiveKey && lastActiveKey !== activeKey) {
      from = measureItem(itemRefs.current, lastActiveKey);
    }

    animRef.current?.cancel();
    animRef.current = null;

    applyGlow(glow, target);
    setGlowReady(true);

    const reduced = prefersReducedMotion();

    // Keep the active item inside the visible viewport when `.nav-group` scrolls on narrow screens (e.g. 360px).
    const activeEl = itemRefs.current.get(activeKey);
    if (activeEl && group.scrollWidth > group.clientWidth + 1) {
      const pad = 8;
      const left = activeEl.offsetLeft;
      const right = left + activeEl.offsetWidth;
      if (left - pad < group.scrollLeft) {
        group.scrollTo({ left: Math.max(0, left - pad), behavior: reduced ? "auto" : "smooth" });
      } else if (right + pad > group.scrollLeft + group.clientWidth) {
        group.scrollTo({ left: right + pad - group.clientWidth, behavior: reduced ? "auto" : "smooth" });
      }
    }

    if (from && !rectsClose(from, target) && !reduced && typeof glow.animate === "function") {
      const sx = target.w > 0 ? from.w / target.w : 1;
      const sy = target.h > 0 ? from.h / target.h : 1;
      const { duration, easing } = readMoveTiming(glow);
      const anim = glow.animate(
        [
          { transform: `translate3d(${from.x}px, ${from.y}px, 0) scale(${sx}, ${sy})` },
          { transform: `translate3d(${target.x}px, ${target.y}px, 0) scale(1, 1)` },
        ],
        { duration, easing },
      );
      animRef.current = anim;
      anim.onfinish = () => {
        if (animRef.current !== anim) return;
        animRef.current = null;
        placedRef.current = true;
        lastActiveKey = activeKey;
        const settled = measureItem(itemRefs.current, activeKey);
        if (settled) applyGlow(glow, settled);
      };
      anim.oncancel = () => {
        if (animRef.current === anim) animRef.current = null;
      };
      return () => {
        // Capture exact mid-flight rect only if the animation has actually advanced
        // (ignores React StrictMode's synchronous double-invoke at currentTime 0).
        if (anim.playState === "running" && anim.currentTime !== null && Number(anim.currentTime) > 0) {
          interruptedRef.current = measureVisual(glow, group);
        }
        anim.cancel();
      };
    }

    placedRef.current = true;
    lastActiveKey = activeKey;
  }, [activeKey]);

  // Keep the highlight glued to its entry on resize and font load without animating.
  useLayoutEffect(() => {
    if (!activeKey) return;
    const el = itemRefs.current.get(activeKey);
    const group = groupRef.current;
    const glow = glowRef.current;
    if (!el || !group || !glow) return;
    const reposition = () => {
      if (animRef.current) return;
      const target = measureItem(itemRefs.current, activeKey);
      if (target) applyGlow(glow, target);
    };
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(reposition);
      ro.observe(el);
      ro.observe(group);
    }
    let dead = false;
    void document.fonts?.ready.then(() => {
      if (!dead) reposition();
    });
    return () => {
      dead = true;
      ro?.disconnect();
    };
  }, [activeKey]);

  const homeLabel = t("home");

  return (
    <nav className={`side${glowReady ? " glow-ready" : ""}`} aria-label="Bereiche" ref={navRef}>
      {/* the brand leads home, like the "Home" entry; a custom logo (branding settings) stays an image */}
      <Link className="brand" href="/" title={homeLabel} onClick={onPick("home")}>
        {brandLogo === DEFAULT_LOGO ? (
          <>
            {/* the design decides which mark shows (globals.css, [data-design]) */}
            <CubeMark />
            <CockpitMark className="brand-mark brand-mark-anexia" />
          </>
        ) : (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={brandLogo} alt="" />
        )}
        <b>{brandName}</b>
      </Link>
      <div className="nav-group" ref={groupRef}>
        <span ref={glowRef} className="nav-glow" aria-hidden="true" />
        <Link ref={setItemRef("home")} className={`nav-item${activeKey === "home" ? " active" : ""}`} href="/" onClick={onPick("home")} aria-current={activeKey === "home" ? "page" : undefined}>
          <span className="nav-label" data-text={homeLabel}>
            {homeLabel}
          </span>
        </Link>
        {ANALYZE.map((a) => {
          const label = t(a.id);
          return (
            <Link key={a.id} ref={setItemRef(a.id)} className={`nav-item${activeKey === a.id ? " active" : ""}`} href={a.href} onClick={onPick(a.id)} aria-current={activeKey === a.id ? "page" : undefined}>
              <span className="nav-label" data-text={label}>
                {label}
              </span>
            </Link>
          );
        })}
      </div>
      <GlobalSearch />
      <div className="navfoot">
        <UserMenu />
      </div>
      <div className="nav-progress" data-active={navLoading ? "true" : undefined} aria-hidden="true">
        <span className="nav-progress-bar" />
      </div>
    </nav>
  );
});
