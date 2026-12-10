"use client";

import { useId, useMemo, useRef, useState } from "react";
import { CockpitMarkOutline } from "@/components/CockpitMarkOutline";

export type CubeOption = {
  id: string;
  label: string;
  /** Why the cube cannot be picked (e.g. fed by another source); shown next to it. */
  note?: string;
};

/** The cube symbol of the Reports page (`CubeIcon` in ReportBrowser). */
function CubeGlyph() {
  return (
    <>
      {/* the design decides which cube icon shows (globals.css, [data-design]) */}
      <svg viewBox="0 0 24 24" aria-hidden="true" className="cube-pick-icon cube-mark-netcup">
        <path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16zM3.27 6.96 12 12.01l8.73-5.05M12 22.08V12" />
      </svg>
      <CockpitMarkOutline className="cube-pick-icon cube-mark-anexia" />
    </>
  );
}

/**
 * "Cube:" at the top of the Data Mapping tab: a combobox that picks an
 * existing cube from the list or takes a typed name for a new one. `onChange`
 * gets the text and the id of the cube it names exactly (case-insensitive),
 * or null for a new cube. English like the rest of the data mapping.
 */
export function CubePicker({
  options,
  text,
  onChange,
  restore,
  disabled,
}: {
  options: CubeOption[];
  text: string;
  onChange: (text: string, id: string | null) => void;
  /** The saved cube, put back when the field is left empty. */
  restore?: { text: string; id: string };
  disabled?: boolean;
}) {
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  // filter only while typing; opening on a picked cube shows the whole list
  const [typed, setTyped] = useState(false);
  const [active, setActive] = useState(0);

  const pickable = (o: CubeOption) => !o.note;
  const match = (t: string) =>
    options.find(
      (o) => pickable(o) && o.label.toLowerCase() === t.trim().toLowerCase(),
    ) ?? null;
  const q = text.trim().toLowerCase();
  const shown = useMemo(
    () =>
      typed && q
        ? options.filter((o) => o.label.toLowerCase().includes(q))
        : options,
    [options, typed, q],
  );
  const exact = match(text);
  const create =
    text.trim() && !options.some((o) => o.label.toLowerCase() === q)
      ? text.trim()
      : null;
  // the rows of the list: cubes, then "Create …"
  const items: (
    { kind: "cube"; o: CubeOption } | { kind: "create"; label: string }
  )[] = [
    ...shown.map((o) => ({ kind: "cube" as const, o })),
    ...(create ? [{ kind: "create" as const, label: create }] : []),
  ];

  function choose(i: number) {
    const item = items[i];
    if (!item) return;
    if (item.kind === "cube") {
      if (!pickable(item.o)) return;
      onChange(item.o.label, item.o.id);
    } else onChange(item.label, null);
    setOpen(false);
    setTyped(false);
  }

  function show() {
    setOpen(true);
    const at = items.findIndex(
      (it) => it.kind === "cube" && it.o.id === exact?.id,
    );
    setActive(at >= 0 ? at : 0);
  }

  function onKey(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!open) return show();
      const step = e.key === "ArrowDown" ? 1 : -1;
      setActive((a) =>
        items.length ? (a + step + items.length) % items.length : 0,
      );
    } else if (e.key === "Enter" && open) {
      e.preventDefault();
      choose(active);
    } else if (e.key === "Escape" && open) {
      e.preventDefault();
      setOpen(false);
    }
  }

  const optionId = (i: number) => `${listId}-o${i}`;

  return (
    <div className="cube-pick">
      <label className="cube-pick-label" htmlFor={`${listId}-input`}>
        <CubeGlyph />
        Cube:
      </label>
      <div className={open ? "cube-combo open" : "cube-combo"}>
        <input
          ref={inputRef}
          id={`${listId}-input`}
          className="field-input"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={listId}
          aria-activedescendant={
            open && items[active] ? optionId(active) : undefined
          }
          autoComplete="off"
          maxLength={80}
          placeholder="Select a cube or enter a new name"
          disabled={disabled}
          value={text}
          onFocus={show}
          onClick={() => !open && show()}
          onBlur={() => {
            setOpen(false);
            setTyped(false);
            if (!text.trim() && restore) onChange(restore.text, restore.id);
          }}
          onKeyDown={onKey}
          onChange={(e) => {
            setTyped(true);
            setOpen(true);
            setActive(0);
            const m = match(e.target.value);
            onChange(e.target.value, m?.id ?? null);
          }}
        />
        <button
          type="button"
          className="cube-combo-toggle"
          tabIndex={-1}
          aria-label="Show cubes"
          disabled={disabled}
          // keep the focus in the input; a click toggles the list
          onMouseDown={(e) => {
            e.preventDefault();
            if (open) setOpen(false);
            else {
              setTyped(false);
              inputRef.current?.focus();
              show();
            }
          }}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="m6 9 6 6 6-6" />
          </svg>
        </button>
        {open && items.length > 0 && (
          <ul
            className="cube-combo-list"
            id={listId}
            role="listbox"
            aria-label="Cubes"
          >
            {items.map((it, i) =>
              it.kind === "cube" ? (
                <li
                  key={it.o.id}
                  id={optionId(i)}
                  role="option"
                  aria-selected={exact?.id === it.o.id}
                  aria-disabled={!pickable(it.o) || undefined}
                  className={
                    [
                      i === active ? "active" : "",
                      exact?.id === it.o.id ? "selected" : "",
                      pickable(it.o) ? "" : "disabled",
                    ]
                      .filter(Boolean)
                      .join(" ") || undefined
                  }
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseEnter={() => setActive(i)}
                  onClick={() => choose(i)}
                >
                  <span>{it.o.label}</span>
                  {it.o.note && (
                    <span className="cube-combo-note">{it.o.note}</span>
                  )}
                </li>
              ) : (
                <li
                  key="create"
                  id={optionId(i)}
                  role="option"
                  aria-selected={false}
                  className={i === active ? "create active" : "create"}
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseEnter={() => setActive(i)}
                  onClick={() => choose(i)}
                >
                  <span>+ Create cube “{it.label}”</span>
                </li>
              ),
            )}
          </ul>
        )}
      </div>
    </div>
  );
}
