"use client";

import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { Nav } from "./Nav";
import { notifyNavStart, onNavProgress } from "./navProgress";

const SHOW_DELAY_MS = 120;
const SAFETY_TIMEOUT_MS = 12_000;

/** The pages with the top bar: Home, the three Analyze areas and Settings. */
function hasTopBar(pathname: string): boolean {
  if (pathname === "/") return true;
  return ["/data", "/reports", "/dashboards", "/settings"].some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

/**
 * Observes committed route changes (pathname + query) inside a Suspense boundary
 * so static prerendering works cleanly while every route transition clears its
 * pending indicator on commit.
 */
function NavRouteWatcher({ onSettled }: { onSettled: (routeKey: string) => void }) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const routeKey = `${pathname}?${searchParams.toString()}`;

  useEffect(() => {
    onSettled(routeKey);
  }, [routeKey, onSettled]);

  return null;
}

/**
 * The page frame with the top bar, mounted ONCE in the root layout. Switching
 * between Home, the Analyze areas and Settings only swaps the content under the
 * bar: the bar itself is never remounted, so the highlight bubble glides from
 * entry to entry instead of being rebuilt with the page.
 *
 * Also coordinates calm, delayed navigation feedback (hairline progress bar +
 * gentle content dimming + `aria-busy`) across the top bar, user menu, global
 * search, internal links and browser back/forward without ever flickering on
 * fast transitions.
 */
export function AppFrame({ brandName, brandLogo, children }: { brandName?: string; brandLogo?: string; children: React.ReactNode }) {
  const pathname = usePathname();
  const tNav = useTranslations("nav");
  const [pending, setPending] = useState(false);
  const [visible, setVisible] = useState(false);

  const visibleRef = useRef(false);
  const delayTimerRef = useRef<number | null>(null);
  const safetyTimerRef = useRef<number | null>(null);
  const settledRouteRef = useRef<string>("");

  const clearTimers = useCallback(() => {
    if (delayTimerRef.current !== null) {
      window.clearTimeout(delayTimerRef.current);
      delayTimerRef.current = null;
    }
    if (safetyTimerRef.current !== null) {
      window.clearTimeout(safetyTimerRef.current);
      safetyTimerRef.current = null;
    }
  }, []);

  const endNavigation = useCallback(() => {
    clearTimers();
    visibleRef.current = false;
    setPending(false);
    setVisible(false);
  }, [clearTimers]);

  const beginNavigation = useCallback(() => {
    setPending(true);
    if (safetyTimerRef.current !== null) window.clearTimeout(safetyTimerRef.current);
    safetyTimerRef.current = window.setTimeout(endNavigation, SAFETY_TIMEOUT_MS);
    if (delayTimerRef.current === null && !visibleRef.current) {
      delayTimerRef.current = window.setTimeout(() => {
        delayTimerRef.current = null;
        visibleRef.current = true;
        setVisible(true);
      }, SHOW_DELAY_MS);
    }
  }, [endNavigation]);

  const handleSettled = useCallback(
    (routeKey: string) => {
      settledRouteRef.current = routeKey;
      endNavigation();
    },
    [endNavigation],
  );

  useEffect(() => {
    const unsubscribe = onNavProgress({ onStart: beginNavigation, onEnd: endNavigation });

    const onClick = (e: MouseEvent) => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const target = e.target as Element | null;
      const anchor = target?.closest("a[href]") as HTMLAnchorElement | null;
      if (!anchor) return;
      if (anchor.target && anchor.target !== "_self") return;
      if (anchor.hasAttribute("download")) return;
      const rawHref = anchor.getAttribute("href");
      if (!rawHref || rawHref.startsWith("#") || rawHref.startsWith("mailto:") || rawHref.startsWith("tel:") || rawHref.startsWith("javascript:")) {
        return;
      }
      notifyNavStart(anchor.href);
    };

    const onPopState = () => {
      const nextKey = `${window.location.pathname}?${window.location.search.replace(/^\?/, "")}`;
      if (settledRouteRef.current && nextKey !== settledRouteRef.current) {
        beginNavigation();
      }
    };

    const onPageShow = () => endNavigation();

    document.addEventListener("click", onClick, true);
    window.addEventListener("popstate", onPopState);
    window.addEventListener("pageshow", onPageShow);

    return () => {
      unsubscribe();
      clearTimers();
      document.removeEventListener("click", onClick, true);
      window.removeEventListener("popstate", onPopState);
      window.removeEventListener("pageshow", onPageShow);
    };
  }, [beginNavigation, endNavigation, clearTimers]);

  const watcher = (
    <Suspense fallback={null}>
      <NavRouteWatcher onSettled={handleSettled} />
    </Suspense>
  );

  const liveStatus = (
    <span className="sr-only" role="status" aria-live="polite">
      {visible ? tNav("loadingPage") : ""}
    </span>
  );

  if (!hasTopBar(pathname)) {
    return (
      <>
        {watcher}
        <div className="nav-progress fixed-top" data-active={visible ? "true" : undefined} aria-hidden="true">
          <span className="nav-progress-bar" />
        </div>
        <div className="nav-stage" data-nav-loading={visible ? "true" : undefined} aria-busy={pending ? "true" : undefined}>
          {children}
        </div>
        {liveStatus}
      </>
    );
  }

  return (
    <div className="app">
      {watcher}
      <a className="skip-content" href="#workspace-content" onClick={e => {
        // Settings uses the hash for its section. Move focus without changing it.
        e.preventDefault();
        document.getElementById("workspace-content")?.focus();
      }}>{tNav("skipContent")}</a>
      <Nav brandName={brandName} brandLogo={brandLogo} navLoading={visible} />
      <div id="workspace-content" tabIndex={-1} className="nav-stage" data-nav-loading={visible ? "true" : undefined} aria-busy={pending ? "true" : undefined}>
        {children}
      </div>
      {liveStatus}
    </div>
  );
}
