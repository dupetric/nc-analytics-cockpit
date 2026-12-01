"use client";

import { useEffect, useRef, useState } from "react";

/** One entry of an ⋯ menu. `danger` marks a destructive entry (shown in --bad). */
export type ActionMenuItem = { label: string; onSelect: () => void; danger?: boolean; disabled?: boolean };

const MENU_WIDTH = 190;

/**
 * The ⋯ menu of a table row or tile (Reports, Source Data). The list is fixed
 * to the viewport so a scrolling table never clips it; it closes on Escape, a
 * click outside, scroll and resize.
 *
 * With `icon`, the icon is shown and turns into ⋯ on hover or focus (report
 * and folder tiles).
 */
export function ActionMenu({ items, label, icon }: { items: ActionMenuItem[]; label: string; icon?: React.ReactNode }) {
  // where the open menu sits, in viewport coordinates; null = closed
  const [at, setAt] = useState<React.CSSProperties | null>(null);
  const open = at !== null;
  const ref = useRef<HTMLSpanElement>(null);

  function toggle() {
    if (open) return setAt(null);
    const r = ref.current!.getBoundingClientRect();
    const height = items.length * 34 + 10;
    // below the button, or above it when there is no room; aligned so it stays on screen
    const top = r.bottom + height + 8 > window.innerHeight ? Math.max(8, r.top - height - 4) : r.bottom + 4;
    setAt(r.left + MENU_WIDTH + 8 > window.innerWidth ? { top, right: Math.max(8, window.innerWidth - r.right) } : { top, left: r.left });
  }

  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent ? e.key === "Escape" : e.type !== "mousedown" || !ref.current?.contains(e.target as Node)) setAt(null);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", close);
    // the menu is fixed to the viewport: it must not stay behind when the page moves
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", close);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [open]);

  if (items.length === 0) return icon ? <span className="row-menu-symbol">{icon}</span> : null;
  return (
    <span className={`row-menu${icon ? " swap" : ""}${open ? " open" : ""}`} ref={ref}>
      <button type="button" className="row-menu-btn" aria-haspopup="menu" aria-expanded={open} aria-label={label} title={label} onClick={toggle}>
        {icon && <span className="row-menu-icon">{icon}</span>}
        <span className="row-menu-dots" aria-hidden="true">
          ⋯
        </span>
      </button>
      {open && (
        <span className="row-menu-list" role="menu" style={at}>
          {items.map((item) => (
            <button
              key={item.label}
              type="button"
              role="menuitem"
              className={item.danger ? "danger" : undefined}
              disabled={item.disabled}
              onClick={() => {
                setAt(null);
                item.onSelect();
              }}
            >
              {item.label}
            </button>
          ))}
        </span>
      )}
    </span>
  );
}
