"use client";

import { useState } from "react";
import type { CubeDimension } from "@/lib/cube/schema";
import type { Member, Zone } from "./model";

/** From this many members on a "Search" field is shown (as in eazyBI). */
export const SEARCH_FROM = 20;

/**
 * The panel of an opened dimension tile: "Select individual members".
 *
 * The first chip stands for all members (no selection); every other chip toggles
 * one member. The selection is the dimension's entry in the query's `filters`,
 * whatever zone the tile is in.
 */
export function MembersPanel({
  dim,
  zone,
  members,
  selected,
  inPages,
  canMoveTo,
  onChange,
  onAddPage,
  onMove,
}: {
  dim: CubeDimension;
  /** The zone of the opened tile. */
  zone: Zone;
  /** undefined while the members are being loaded. */
  members: Member[] | undefined;
  selected: string[];
  /** The dimension already is a page filter. */
  inPages: boolean;
  /** Zones the tile can be moved to without the mouse. */
  canMoveTo: Zone[];
  onChange: (next: string[]) => void;
  onAddPage: () => void;
  onMove: (to: Zone) => void;
}) {
  const [text, setText] = useState("");
  const known = members ?? [];
  // a selected member that has no data right now is still part of the selection
  const missing = selected.filter((k) => !known.some((m) => m.key === k)).map((k) => ({ key: k, label: dim.memberLabels?.[k] ?? k }));
  const all = [...known, ...missing];
  const needle = text.trim().toLowerCase();
  const shown = needle ? all.filter((m) => m.label.toLowerCase().includes(needle)) : all;
  const toggle = (key: string) => onChange(selected.includes(key) ? selected.filter((k) => k !== key) : [...selected, key]);
  const zoneName: Record<Zone, string> = { pages: "Page filters", rows: "Rows", columns: "Columns" };

  return (
    <section className="eb-panel" aria-label={`${dim.label}: Select individual members`}>
      <div className="eb-panel-head">
        <h4>Select individual members</h4>
        {all.length >= SEARCH_FROM && (
          <input className="eb-input eb-panel-search" type="search" value={text} placeholder="Search" aria-label={`${dim.label} durchsuchen`} onChange={(e) => setText(e.target.value)} />
        )}
      </div>
      <div className="eb-chips">
        <button type="button" className="eb-chip all" aria-pressed={selected.length === 0} onClick={() => onChange([])}>
          All {dim.label}
        </button>
        {shown.map((m) => (
          <button key={m.key} type="button" className="eb-chip" aria-pressed={selected.includes(m.key)} onClick={() => toggle(m.key)}>
            {m.label}
          </button>
        ))}
        {members === undefined && <span className="eb-muted">Werte werden geladen …</span>}
        {members !== undefined && all.length === 0 && <span className="eb-muted">Für diese Dimension gibt es keine Werte.</span>}
        {all.length > 0 && shown.length === 0 && <span className="eb-muted">Kein Wert passt zu „{text}“.</span>}
      </div>
      <div className="eb-panel-foot">
        <span className="eb-muted">{selected.length === 0 ? "Alle Werte werden gezeigt." : `${selected.length} selected`}</span>
        <span className="eb-panel-actions">
          {canMoveTo.map((to) => (
            <button key={to} type="button" className="linkbtn" title={`${dim.label} von „${zoneName[zone]}“ nach „${zoneName[to]}“ verschieben`} onClick={() => onMove(to)}>
              Move to {zoneName[to]}
            </button>
          ))}
          {!inPages && (
            <button type="button" className="btn small ghost" title="Zusätzlich als Seitenfilter über dem Ergebnis anzeigen" onClick={onAddPage}>
              Page filters
            </button>
          )}
        </span>
      </div>
    </section>
  );
}
