"use client";

import { useState } from "react";
import type { CubeDimension } from "@/lib/cube/schema";
import { Icon } from "./icons";
import type { Member } from "./model";
import { Popover, useDropdown } from "./Popover";

/** From this many members on a "Search" field is shown (as in eazyBI). */
const SEARCH_FROM = 20;

/**
 * One page filter above the result: a button that names the current selection of
 * a dimension and opens a list to change it.
 *
 * "single" (the default) replaces the selection with the clicked member and closes
 * the list; "multiple" shows checkboxes and stays open. The mode is a way of
 * choosing, not part of the report: what is stored is the selection.
 */
export function PageFilterButton({
  dim,
  members,
  selected,
  onChange,
}: {
  dim: CubeDimension;
  /** undefined while the members are being loaded. */
  members: Member[] | undefined;
  selected: string[];
  onChange: (next: string[]) => void;
}) {
  const menu = useDropdown();
  // a selection of several members can only have been made in "multiple"
  const [multiple, setMultiple] = useState(selected.length > 1);
  const [text, setText] = useState("");

  const known = members ?? [];
  const labelOf = (key: string) => known.find((m) => m.key === key)?.label ?? dim.memberLabels?.[key] ?? key;
  const missing = selected.filter((k) => !known.some((m) => m.key === k)).map((k) => ({ key: k, label: labelOf(k) }));
  const all = [...known, ...missing];
  const needle = text.trim().toLowerCase();
  const shown = needle ? all.filter((m) => m.label.toLowerCase().includes(needle)) : all;
  // "Team: All" rather than "All Team": the dimension label is singular
  const allLabel = `${dim.label}: All`;
  const current = selected.length === 0 ? allLabel : selected.length === 1 ? labelOf(selected[0]) : `${dim.label}: ${selected.length} selected`;

  function close() {
    menu.close();
    setText("");
  }

  function pick(key: string | null) {
    if (key === null) onChange([]);
    else if (!multiple) onChange([key]);
    else onChange(selected.includes(key) ? selected.filter((k) => k !== key) : [...selected, key]);
    if (!multiple) close();
  }

  return (
    <>
      <button type="button" className={`eb-page${selected.length ? " set" : ""}`} title={dim.label} {...menu.trigger}>
        <span>{current}</span>
        <Icon name="caret" />
      </button>
      {menu.anchor && (
        <Popover anchor={menu.anchor} onClose={close} label={`Page filter ${dim.label}`} role="dialog" className="eb-pagelist">
          {all.length >= SEARCH_FROM && (
            <input className="eb-input" type="search" value={text} placeholder="Search" aria-label={`Search ${dim.label}`} data-autofocus onChange={(e) => setText(e.target.value)} />
          )}
          <div className="eb-pagelist-items">
            {!needle && <Option label={allLabel} checked={selected.length === 0} multiple={multiple} onSelect={() => pick(null)} />}
            {shown.map((m) => (
              <Option key={m.key} label={m.label} checked={selected.includes(m.key)} multiple={multiple} onSelect={() => pick(m.key)} />
            ))}
            {members === undefined && <span className="eb-muted">Loading members…</span>}
            {needle && shown.length === 0 && <span className="eb-muted">No member matches “{text}”.</span>}
          </div>
          <div className="eb-pagelist-foot" role="radiogroup" aria-label="Selection mode">
            <button type="button" role="radio" aria-checked={!multiple} onClick={() => setMultiple(false)}>
              single
            </button>
            <button type="button" role="radio" aria-checked={multiple} onClick={() => setMultiple(true)}>
              multiple
            </button>
          </div>
        </Popover>
      )}
    </>
  );
}

function Option({ label, checked, multiple, onSelect }: { label: string; checked: boolean; multiple: boolean; onSelect: () => void }) {
  if (multiple) {
    return (
      <label className="eb-option">
        <input type="checkbox" checked={checked} onChange={onSelect} />
        <span>{label}</span>
      </label>
    );
  }
  return (
    <button type="button" className="eb-option" aria-pressed={checked} onClick={onSelect}>
      <span>{label}</span>
    </button>
  );
}
