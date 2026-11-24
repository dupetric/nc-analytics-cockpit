"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Icon } from "./icons";

/**
 * Menus and dropdowns of the report editor.
 *
 * A popover is fixed to the viewport next to the element that opened it and
 * rendered at the end of the document, so no panel with `overflow` can clip it
 * (same idea as the ⋯ menu of the Reports page). It closes on Escape, on a click
 * outside and when the page scrolls or is resized, and gives the focus back to
 * where it came from.
 */

const GAP = 4;
const EDGE = 8;
const FOCUSABLE = "button:not(:disabled), input:not(:disabled), select:not(:disabled), a[href]";

export function Popover({
  anchor,
  onClose,
  label,
  className,
  role = "menu",
  align = "left",
  children,
}: {
  /** Where the opening element is, in viewport coordinates (`getBoundingClientRect`). */
  anchor: DOMRect;
  onClose: () => void;
  label: string;
  className?: string;
  role?: "menu" | "dialog" | "listbox";
  /** Which edge of the anchor the popover lines up with. */
  align?: "left" | "right";
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  // hidden until measured: the size decides on which side of the anchor it fits
  const [style, setStyle] = useState<React.CSSProperties>({ top: 0, left: 0, visibility: "hidden" });
  const close = useRef(onClose);
  close.current = onClose;
  // what had the focus before the popover took it
  const opener = useRef<HTMLElement | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (!opener.current && document.activeElement instanceof HTMLElement && !el.contains(document.activeElement)) opener.current = document.activeElement;
    const box = el.getBoundingClientRect();
    const below = window.innerHeight - anchor.bottom - GAP - EDGE;
    const above = anchor.top - GAP - EDGE;
    const up = box.height > below && above > below;
    const wanted = align === "right" ? anchor.right - box.width : anchor.left;
    const left = Math.max(EDGE, Math.min(wanted, window.innerWidth - box.width - EDGE));
    // Anchored at the near edge, so a menu that grows (an opened section) grows away
    // from the anchor; what does not fit scrolls inside the popover.
    setStyle(up ? { bottom: window.innerHeight - anchor.top + GAP, left, maxHeight: above } : { top: anchor.bottom + GAP, left, maxHeight: Math.max(below, 120) });
    const first = el.querySelector<HTMLElement>("[data-autofocus]") ?? el.querySelector<HTMLElement>(FOCUSABLE) ?? el;
    first.focus({ preventScroll: true });
  }, [anchor, align]);

  useEffect(() => {
    const inside = (e: Event) => e.target instanceof Node && !!ref.current?.contains(e.target);
    const down = (e: MouseEvent) => {
      // The button that opened the popover closes it itself (it toggles). Browsers
      // that do not focus a clicked button leave no opener: then any open dropdown
      // button counts.
      const target = e.target instanceof Element ? e.target : null;
      const button = opener.current ? (target && opener.current.contains(target) ? opener.current : null) : (target?.closest("[aria-haspopup]") ?? null);
      if (!inside(e) && button?.getAttribute("aria-expanded") !== "true") close.current();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // a dialog below must not close together with its dropdown
      e.stopPropagation();
      close.current();
    };
    // fixed to the viewport: it must not stay behind when the page moves
    const moved = (e: Event) => !inside(e) && close.current();
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key, true);
    window.addEventListener("scroll", moved, true);
    window.addEventListener("resize", moved);
    return () => {
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", key, true);
      window.removeEventListener("scroll", moved, true);
      window.removeEventListener("resize", moved);
      // The focus was inside and is gone with the popover: back to the opener.
      // A click elsewhere has already moved it, then it stays there.
      const from = opener.current;
      if (from?.isConnected && (document.activeElement === document.body || document.activeElement === null)) from.focus({ preventScroll: true });
    };
  }, []);

  /** Arrow keys walk through the entries like in a native menu. */
  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    if (e.target instanceof HTMLSelectElement) return;
    const items = [...(ref.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])];
    if (items.length === 0) return;
    e.preventDefault();
    const at = items.indexOf(document.activeElement as HTMLElement);
    const next = e.key === "ArrowDown" ? (at + 1) % items.length : (at - 1 + items.length) % items.length;
    items[next].focus();
  }

  return createPortal(
    <div ref={ref} className={`eb-pop${className ? ` ${className}` : ""}`} role={role} aria-label={label} tabIndex={-1} style={style} onKeyDown={onKeyDown}>
      {children}
    </div>,
    document.body,
  );
}

/** One entry of a menu. `checked` shows a tick in front (undefined = no room for one). */
export function MenuItem({
  children,
  onSelect,
  danger,
  checked,
  disabled,
  title,
}: {
  children: React.ReactNode;
  onSelect: () => void;
  danger?: boolean;
  checked?: boolean;
  disabled?: boolean;
  title?: string;
}) {
  return (
    <button
      type="button"
      role={checked === undefined ? "menuitem" : "menuitemcheckbox"}
      aria-checked={checked}
      className={`eb-item${danger ? " danger" : ""}`}
      disabled={disabled}
      title={title}
      onClick={onSelect}
    >
      {checked !== undefined && <span className="eb-item-tick">{checked && <Icon name="check" />}</span>}
      <span className="eb-item-text">{children}</span>
    </button>
  );
}

/**
 * A menu entry with entries of its own ("Order by ▸"). They open in place, below
 * the entry: a menu beside the menu would have to fit next to it, which a table
 * header near the edge of the window cannot promise.
 */
export function MenuGroup({
  label,
  open,
  onToggle,
  disabled,
  title,
  children,
}: {
  label: string;
  open: boolean;
  onToggle: () => void;
  disabled?: boolean;
  title?: string;
  children: React.ReactNode;
}) {
  return (
    <>
      <button type="button" role="menuitem" aria-haspopup="menu" aria-expanded={open} className="eb-item eb-item-group" disabled={disabled} title={title} onClick={onToggle}>
        <span className="eb-item-text">{label}</span>
        <Icon name={open ? "caret" : "chevron"} />
      </button>
      {open && (
        <div className="eb-sub" role="group" aria-label={label}>
          {children}
        </div>
      )}
    </>
  );
}

export function MenuDivider() {
  return <div className="eb-divider" role="separator" />;
}

/**
 * State of one dropdown button: the rectangle of the button while its popover is
 * open. Spread `trigger` on the button and render the popover while `anchor` is set.
 */
export function useDropdown() {
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  return {
    anchor,
    close: () => setAnchor(null),
    trigger: {
      "aria-haspopup": "menu" as const,
      "aria-expanded": anchor !== null,
      onClick: (e: React.MouseEvent<HTMLElement>) => setAnchor(anchor ? null : e.currentTarget.getBoundingClientRect()),
    },
  };
}
