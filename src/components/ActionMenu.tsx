"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

/** One entry of an ⋯ menu. `danger` marks a destructive entry (shown in --bad). */
export type ActionMenuItem = { label: string; onSelect: () => void; danger?: boolean; disabled?: boolean };

const MENU_WIDTH = 190;

/**
 * The ⋯ menu of a table row or tile (Reports, Dashboards, Source Data). Rendered
 * in a portal on `document.body` and fixed to the viewport so neither scrolling
 * tables nor cards with `overflow: hidden`, `transform` or `backdrop-filter`
 * clip or offset it; closes on Escape, click outside, scroll and resize.
 *
 * With `icon`, the icon is shown and turns into ⋯ on hover or focus (report
 * and folder tiles).
 */
export function ActionMenu({ items, label, icon }: { items: ActionMenuItem[]; label: string; icon?: React.ReactNode }) {
  // where the open menu sits, in viewport coordinates; null = closed
  const [at, setAt] = useState<React.CSSProperties | null>(null);
  const open = at !== null;
  const menuId = useId();
  const ref = useRef<HTMLSpanElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLSpanElement>(null);
  const initialFocus = useRef<"first" | "last" | "none">("none");

  const close = useCallback((returnFocus = false) => {
    setAt(null);
    if (returnFocus) btnRef.current?.focus({ preventScroll: true });
  }, []);

  const enabledItems = useCallback(
    () => [...(listRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [])],
    [],
  );

  const focusEdge = useCallback(
    (which: "first" | "last") => {
      const list = enabledItems();
      if (list.length === 0) return;
      (which === "first" ? list[0] : list[list.length - 1]).focus({ preventScroll: true });
    },
    [enabledItems],
  );

  function openWith(focus: "first" | "last" | "none") {
    const r = ref.current?.getBoundingClientRect();
    if (!r) return;
    const height = items.length * 38 + 18;
    // below the button, or above it when there is no room; aligned so it stays on screen
    const top = r.bottom + height + 8 > window.innerHeight ? Math.max(8, r.top - height - 4) : r.bottom + 4;
    initialFocus.current = focus;
    setAt(
      r.left + MENU_WIDTH + 8 > window.innerWidth
        ? { top, right: Math.max(8, window.innerWidth - r.right) }
        : { top, left: Math.max(8, r.left) },
    );
  }

  function onTriggerClick(e: React.MouseEvent<HTMLButtonElement>) {
    if (open) close(false);
    else openWith(e.detail === 0 ? "first" : "none");
  }

  function onTriggerKeyDown(e: React.KeyboardEvent<HTMLButtonElement>) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (open) focusEdge("first");
      else openWith("first");
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (open) focusEdge("last");
      else openWith("last");
    } else if (e.key === "Tab" && open) {
      close(false);
    }
  }

  function onMenuKeyDown(e: React.KeyboardEvent<HTMLSpanElement>) {
    if (e.key === "Tab") {
      setAt(null);
      // Restore focus to the trigger before the browser advances Tab so focus continues in document order.
      btnRef.current?.focus({ preventScroll: true });
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Home" && e.key !== "End") return;
    const list = enabledItems();
    if (list.length === 0) return;
    e.preventDefault();
    if (e.key === "Home") {
      list[0].focus();
      return;
    }
    if (e.key === "End") {
      list[list.length - 1].focus();
      return;
    }
    const idx = list.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      idx < 0
        ? e.key === "ArrowDown"
          ? 0
          : list.length - 1
        : e.key === "ArrowDown"
          ? (idx + 1) % list.length
          : (idx - 1 + list.length) % list.length;
    list[next].focus();
  }

  useLayoutEffect(() => {
    if (!open) return;
    const mode = initialFocus.current;
    initialFocus.current = "none";
    if (mode === "first" || mode === "last") focusEdge(mode);
  }, [open, focusEdge]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (ref.current?.contains(target) || listRef.current?.contains(target)) return;
      close(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      close(true);
    };
    // the menu is fixed to the viewport: it must not stay behind when the page moves
    const onScroll = (e: Event) => {
      if (e.target instanceof Node && listRef.current?.contains(e.target)) return;
      close(false);
    };
    const onResize = () => close(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
    };
  }, [open, close]);

  if (items.length === 0) return icon ? <span className="row-menu-symbol">{icon}</span> : null;
  return (
    <span className={`row-menu${icon ? " swap" : ""}${open ? " open" : ""}`} ref={ref}>
      <button
        ref={btnRef}
        type="button"
        className="row-menu-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={label}
        title={label}
        onClick={onTriggerClick}
        onKeyDown={onTriggerKeyDown}
      >
        {icon && <span className="row-menu-icon">{icon}</span>}
        <span className="row-menu-dots" aria-hidden="true">
          ⋯
        </span>
      </button>
      {open &&
        createPortal(
          <span ref={listRef} id={menuId} className="row-menu-list" role="menu" aria-label={label} style={at} onKeyDown={onMenuKeyDown}>
            {items.map((item) => (
              <button
                key={item.label}
                type="button"
                role="menuitem"
                tabIndex={-1}
                className={item.danger ? "danger" : undefined}
                disabled={item.disabled}
                onClick={() => {
                  // A dialog opened by this action should return to the persistent trigger.
                  close(true);
                  item.onSelect();
                }}
              >
                {item.label}
              </button>
            ))}
          </span>,
          document.body,
        )}
    </span>
  );
}
