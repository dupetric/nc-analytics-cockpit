"use client";

const START_EVENT = "cockpit:nav-start";
const END_EVENT = "cockpit:nav-end";

/**
 * Resolves whether navigating to `href` leaves the current pathname + query.
 * Returns "navigate" for cross-route same-origin App Router transitions,
 * "same" for the current route (including hash-only jumps), or "ignore" for
 * external URLs and `/api/` endpoints (downloads, docs, auth redirects).
 */
export function classifyNavigation(href: string): "navigate" | "same" | "ignore" {
  if (typeof window === "undefined") return "ignore";
  try {
    const url = new URL(href, window.location.href);
    if (url.origin !== window.location.origin) return "ignore";
    if (url.pathname.startsWith("/api/")) return "ignore";
    if (url.pathname === window.location.pathname && url.search === window.location.search) {
      return "same";
    }
    return "navigate";
  } catch {
    return "ignore";
  }
}

/** Signals that a client-side route transition is starting. */
export function notifyNavStart(href?: string): void {
  if (typeof window === "undefined") return;
  if (href) {
    const kind = classifyNavigation(href);
    if (kind === "ignore") return;
    if (kind === "same") {
      window.dispatchEvent(new Event(END_EVENT));
      return;
    }
  }
  window.dispatchEvent(new Event(START_EVENT));
}

/** Signals that any in-flight route transition has settled or been cancelled. */
export function notifyNavEnd(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(END_EVENT));
}

export function onNavProgress(handlers: { onStart: () => void; onEnd: () => void }): () => void {
  window.addEventListener(START_EVENT, handlers.onStart);
  window.addEventListener(END_EVENT, handlers.onEnd);
  return () => {
    window.removeEventListener(START_EVENT, handlers.onStart);
    window.removeEventListener(END_EVENT, handlers.onEnd);
  };
}
