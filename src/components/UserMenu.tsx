"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";
import { notifyNavStart } from "./navProgress";
import { ThemeToggle } from "./ThemeToggle";

const EDGE = 8;
const GAP = 8;

/**
 * User menu button in the top-right corner of the navigation bar.
 * Opens a right-aligned menu in a portal (outside `nav.side` so its glass
 * backdrop blurs the page cleanly without nested backdrop-filter clipping):
 * appearance (ThemeToggle), divider, Settings and Sign out.
 */
export function UserMenu() {
  const t = useTranslations("nav");
  const pathname = usePathname();
  const onSettings = pathname === "/settings" || pathname.startsWith("/settings/");
  const menuId = useId();
  const btnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<React.CSSProperties>({ top: EDGE, right: EDGE });
  const initialFocus = useRef<"first" | "last" | "trigger">("trigger");

  const close = useCallback((returnFocus = false) => {
    setOpen(false);
    if (returnFocus) btnRef.current?.focus({ preventScroll: true });
  }, []);

  /** Navigable rows in the menu: ThemeToggle (active button), Settings, Sign out. */
  const rowTargets = useCallback((): HTMLElement[] => {
    const el = menuRef.current;
    if (!el) return [];
    const targets: HTMLElement[] = [];
    const activeTheme =
      el.querySelector<HTMLElement>('.theme-toggle button[data-active="true"]') ??
      el.querySelector<HTMLElement>(".theme-toggle button");
    if (activeTheme) targets.push(activeTheme);
    el.querySelectorAll<HTMLElement>('[role="menuitem"]').forEach((item) => targets.push(item));
    return targets;
  }, []);

  const computePos = useCallback((): React.CSSProperties => {
    const r = btnRef.current?.getBoundingClientRect();
    if (!r) return { top: EDGE, right: EDGE };
    const right = Math.max(EDGE, window.innerWidth - r.right);
    const top = Math.min(r.bottom + GAP, window.innerHeight - 160);
    return { top, right };
  }, []);

  const focusRow = useCallback(
    (which: "first" | "last") => {
      const targets = rowTargets();
      if (targets.length === 0) return;
      const target = which === "first" ? targets[0] : targets[targets.length - 1];
      target.focus({ preventScroll: true });
    },
    [rowTargets],
  );

  useLayoutEffect(() => {
    if (!open) return;
    const mode = initialFocus.current;
    if (mode === "first" || mode === "last") focusRow(mode);
  }, [open, focusRow]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (btnRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      close(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close(true);
      }
    };
    const onResize = () => close(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onResize);
    };
  }, [open, close]);

  function openWith(mode: "first" | "last" | "trigger") {
    // Compute position before mounting so the menu is never rendered with visibility:hidden
    // (browsers refuse to focus hidden elements during the initial layout effect).
    setPos(computePos());
    initialFocus.current = mode;
    setOpen(true);
  }

  function onTriggerClick(e: React.MouseEvent<HTMLButtonElement>) {
    if (open) close(false);
    else openWith(e.detail === 0 ? "first" : "trigger");
  }

  function onTriggerKeyDown(e: React.KeyboardEvent<HTMLButtonElement>) {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      if (open) close(true);
      else openWith("first");
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      if (open) focusRow("first");
      else openWith("first");
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (open) focusRow("last");
      else openWith("last");
    } else if (e.key === "Tab" && open) {
      close(false);
    }
  }

  function onMenuKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (e.key === "Tab") {
      close(false);
      return;
    }
    const active = document.activeElement as HTMLElement | null;
    if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && active?.closest(".theme-toggle")) {
      const btns = [...(menuRef.current?.querySelectorAll<HTMLElement>(".theme-toggle button") ?? [])];
      const idx = btns.indexOf(active);
      if (idx >= 0 && btns.length > 1) {
        e.preventDefault();
        btns[(idx + (e.key === "ArrowRight" ? 1 : btns.length - 1)) % btns.length].focus();
      }
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Home" && e.key !== "End") return;
    const targets = rowTargets();
    if (targets.length === 0) return;
    e.preventDefault();
    if (e.key === "Home") {
      targets[0].focus();
      return;
    }
    if (e.key === "End") {
      targets[targets.length - 1].focus();
      return;
    }
    const currentIdx = targets.findIndex((el) => el === active || (el.closest(".theme-toggle") && active?.closest(".theme-toggle")));
    if (currentIdx < 0) {
      targets[e.key === "ArrowDown" ? 0 : targets.length - 1].focus();
      return;
    }
    const next = e.key === "ArrowDown" ? (currentIdx + 1) % targets.length : (currentIdx - 1 + targets.length) % targets.length;
    targets[next].focus();
  }

  return (
    <div className="user-menu">
      <button
        ref={btnRef}
        type="button"
        className={`user-menu-btn${open ? " open" : ""}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={t("userMenu")}
        title={t("userMenu")}
        onClick={onTriggerClick}
        onKeyDown={onTriggerKeyDown}
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="9.5" />
          <circle cx="12" cy="9.5" r="3" />
          <path d="M5.8 19.2a6.6 6.6 0 0 1 12.4 0" />
        </svg>
      </button>

      {open &&
        createPortal(
          <div
            ref={menuRef}
            id={menuId}
            className="user-menu-panel"
            role="menu"
            aria-label={t("userMenu")}
            tabIndex={-1}
            style={pos}
            onKeyDown={onMenuKeyDown}
          >
            <div className="user-menu-row">
              <span className="user-menu-label">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <circle cx="12" cy="12" r="9" />
                  <path d="M12 3a9 9 0 0 0 0 18z" fill="currentColor" stroke="none" />
                </svg>
                <span>{t("appearance")}</span>
              </span>
              <ThemeToggle />
            </div>

            <div className="user-menu-sep" role="separator" />

            <Link
              className={`user-menu-item${onSettings ? " active" : ""}`}
              role="menuitem"
              href="/settings"
              aria-current={onSettings ? "page" : undefined}
              onClick={() => {
                notifyNavStart("/settings");
                close(false);
              }}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <circle cx="12" cy="12" r="3" />
                <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
              </svg>
              <span>{t("settings")}</span>
            </Link>

            <form className="user-menu-form" method="post" action="/api/auth/logout">
              <button className="user-menu-item" role="menuitem" type="submit">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
                  <polyline points="16 17 21 12 16 7" />
                  <line x1="21" y1="12" x2="9" y2="12" />
                </svg>
                <span>{t("logout")}</span>
              </button>
            </form>
          </div>,
          document.body,
        )}
    </div>
  );
}
