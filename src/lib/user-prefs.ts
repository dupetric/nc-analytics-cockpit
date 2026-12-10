import { RANGES, type Range } from "./ranges";

/** localStorage key for the user's preferred default range on the start page. */
export const DEFAULT_RANGE_KEY = "cockpit-default-range";
/** localStorage key for the user's preferred Reports view ("list" | "grid"), shared with ReportBrowser. */
export const REPORTS_VIEW_KEY = "cockpit-reports-view";

export type ListView = "list" | "grid";

export function isRange(value: unknown): value is Range {
  return typeof value === "string" && (RANGES as readonly string[]).includes(value);
}

export function readDefaultRange(): Range {
  try {
    const v = localStorage.getItem(DEFAULT_RANGE_KEY);
    if (isRange(v)) return v;
  } catch {
    // SSR or blocked storage: fall back to the default range
  }
  return "day";
}

export function writeDefaultRange(range: Range): void {
  try {
    localStorage.setItem(DEFAULT_RANGE_KEY, range);
  } catch {
    // private mode or blocked storage
  }
}

export function readReportsView(): ListView {
  try {
    return localStorage.getItem(REPORTS_VIEW_KEY) === "grid" ? "grid" : "list";
  } catch {
    return "list";
  }
}

export function writeReportsView(view: ListView): void {
  try {
    localStorage.setItem(REPORTS_VIEW_KEY, view);
  } catch {
    // private mode or blocked storage
  }
}

export function readCookie(name: string): string | undefined {
  try {
    if (typeof document === "undefined") return undefined;
    const prefix = `${name}=`;
    return document.cookie
      .split("; ")
      .find((c) => c.startsWith(prefix))
      ?.slice(prefix.length);
  } catch {
    return undefined;
  }
}

export function writeCookie(name: string, value: string): void {
  try {
    if (typeof document === "undefined") return;
    document.cookie = `${name}=${value}; path=/; max-age=31536000; samesite=lax`;
  } catch {
    // blocked cookies
  }
}
