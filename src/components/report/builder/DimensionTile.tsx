"use client";

import { useDraggable, useDroppable } from "@dnd-kit/core";
import { useCallback } from "react";
import type { CubeDimension } from "@/lib/cube/schema";
import { Icon } from "./icons";
import type { Place, Zone } from "./model";

/**
 * The tiles of the report editor and the zones they are dragged between.
 *
 * A tile is a button first: clicking an unused dimension puts it on the rows,
 * clicking a tile in a zone opens its member selection. Dragging starts after a few
 * pixels (see the sensor in `ReportBuilder`), so a click stays a click.
 */

/** What is being dragged. */
export type DragData = { type: "dim"; key: string; from: Place; keys?: string[] } | { type: "measure"; key: string };
/** Where it can be dropped: a zone (optionally on one of its tiles) or a selected measure. */
export type DropData = { type: "zone"; zone: Place; target?: string } | { type: "measure"; key: string };

/** The rectangle of the whole tile a button sits in: the member popover opens below it. */
function tileRect(e: React.MouseEvent<HTMLElement>): DOMRect {
  return (e.currentTarget.closest(".eb-tile") ?? e.currentTarget).getBoundingClientRect();
}

/**
 * A dimension that is not used yet, in the "Dimensions" row: one card with the
 * chevron and the name. Clicking the name puts the dimension on the rows; the
 * chevron opens the element tree of the dimension (the members grouped as a
 * hierarchy, as in eazyBI's dimension browser) in a popover below the tile.
 */
export function AvailableTile({
  dim,
  summary,
  expanded,
  onAdd,
  onToggle,
}: {
  dim: CubeDimension;
  /** The member selection in short ("3 selected"), if there is one. */
  summary?: string;
  /** The element tree is open below the row. */
  expanded: boolean;
  onAdd: () => void;
  onToggle: (anchor: DOMRect) => void;
}) {
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: `list:${dim.key}`,
    data: { type: "dim", key: dim.key, from: "list" } satisfies DragData,
  });
  return (
    <span ref={setNodeRef} className={`eb-tile available${expanded ? " open" : ""}${isDragging ? " dragging" : ""}`}>
      <button
        type="button"
        className="eb-tile-caret"
        aria-expanded={expanded}
        aria-label={expanded ? `Collapse members of ${dim.label}` : `Show members of ${dim.label}`}
        title={expanded ? "Collapse members" : "Show members of the dimension"}
        onClick={(e) => onToggle(tileRect(e))}
      >
        <Icon name={expanded ? "caret" : "chevron"} />
      </button>
      <button
        type="button"
        className="eb-tile-main"
        title={dim.description ? `${dim.description} Click: add to rows.` : "Click: add to rows."}
        {...listeners}
        {...attributes}
        onClick={onAdd}
      >
        <b>{dim.label}</b>
        {summary && <span className="eb-tile-sum">{summary}</span>}
      </button>
    </span>
  );
}

/**
 * The consolidated time group in the "Dimensions" row: ONE tile for the whole
 * time hierarchy (Jahr, Monat, Woche, Tag, Wochentag) instead of one tile per
 * level. Clicking the name puts the default level (the week, if still free,
 * otherwise the coarsest free level) on the rows; the chevron opens the
 * consolidated levels tree in a popover below the tile.
 */
export function TimeGroupTile({
  label,
  sub,
  defaultKey,
  summary,
  expanded,
  onAdd,
  onToggle,
}: {
  /** The name of the dimension the levels belong to ("Zeit", "Person"). */
  label: string;
  /** The levels, in hierarchy order, as small subtext on the tile (only shown when set). */
  sub?: string;
  /** The level a click or drag puts on the rows. */
  defaultKey: string;
  /** The member selection of the levels in short, if there is one. */
  summary?: string;
  /** The levels tree is open below the row. */
  expanded: boolean;
  onAdd: () => void;
  onToggle: (anchor: DOMRect) => void;
}) {
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: `list:${defaultKey}`,
    data: { type: "dim", key: defaultKey, from: "list" } satisfies DragData,
  });
  return (
    <span ref={setNodeRef} className={`eb-tile available group${expanded ? " open" : ""}${isDragging ? " dragging" : ""}`}>
      <button
        type="button"
        className="eb-tile-caret"
        aria-expanded={expanded}
        aria-label={expanded ? `Collapse levels of ${label}` : `Show levels of ${label}`}
        title={expanded ? "Collapse levels" : "Show levels"}
        onClick={(e) => onToggle(tileRect(e))}
      >
        <Icon name={expanded ? "caret" : "chevron"} />
      </button>
      <button
        type="button"
        className="eb-tile-main"
        title={sub ? `Dimension with the levels ${sub}. Click: a level to rows.` : "Dimension with levels. Click: a level to rows."}
        {...listeners}
        {...attributes}
        onClick={onAdd}
      >
        <b>{label}</b>
        {sub && <span className="eb-tile-levels">{sub}</span>}
        {summary && <span className="eb-tile-sum">{summary}</span>}
      </button>
    </span>
  );
}

/**
 * A dimension in a zone: opens on click (popover below the tile), can be dragged
 * on and dropped on. A dimension with levels ("Person" → Firstname, Lastname) is
 * ONE tile per zone: it carries the name of the dimension, the levels shown in
 * this zone stand next to it (`level`), and it moves with all of them (`keys`).
 */
export function ZoneTile({
  zone,
  dim,
  keys,
  name,
  level,
  summary,
  expanded,
  onToggle,
  onRemove,
}: {
  zone: Zone;
  /** The dimension of the tile; for a dimension with levels its first level in this zone. */
  dim: CubeDimension;
  /** A dimension with levels: the keys of all its levels in this zone, in zone order. */
  keys?: string[];
  /** The name of the dimension ("Person"); for a plain dimension its own label. */
  name: string;
  /** The levels of the dimension shown in this zone ("Firstname, Lastname"), if it has levels. */
  level?: string;
  /** The member selection in short ("3 selected"), if there is one. */
  summary?: string;
  expanded: boolean;
  onToggle: (anchor: DOMRect) => void;
  onRemove: () => void;
}) {
  const id = `${zone}:${dim.key}`;
  const drag = useDraggable({ id, data: { type: "dim", key: dim.key, from: zone, ...(keys ? { keys } : {}) } satisfies DragData });
  // dropping another tile on this one puts it at this position
  const drop = useDroppable({ id: `tile:${id}`, data: { type: "zone", zone, target: dim.key } satisfies DropData });
  const setDrag = drag.setNodeRef;
  const setDrop = drop.setNodeRef;
  // one element is both: the thing that is dragged and a place to drop on
  const setRef = useCallback(
    (el: HTMLElement | null) => {
      setDrag(el);
      setDrop(el);
    },
    [setDrag, setDrop],
  );
  return (
    <span
      ref={setRef}
      className={`eb-tile in-zone${expanded ? " open" : ""}${drag.isDragging ? " dragging" : ""}${drop.isOver && !drag.isDragging ? " over" : ""}`}
    >
      {/* built like the tiles under "Dimensions": the chevron opens the members */}
      <button
        type="button"
        className="eb-tile-caret"
        aria-expanded={expanded}
        aria-label={expanded ? (keys ? `Collapse levels of ${name}` : `Collapse members of ${name}`) : keys ? `Show levels of ${name}` : `Show members of ${name}`}
        title={expanded ? (keys ? "Collapse levels" : "Collapse members") : keys ? "Show levels of the dimension" : "Show members of the dimension"}
        onClick={(e) => onToggle(tileRect(e))}
      >
        <Icon name={expanded ? "caret" : "chevron"} />
      </button>
      <button type="button" className="eb-tile-main" title={keys ? undefined : dim.description} {...drag.listeners} {...drag.attributes} onClick={(e) => onToggle(tileRect(e))}>
        <b>{name}</b>
        {level && <span className="eb-tile-levels">{level}</span>}
        {summary && <span className="eb-tile-sum">{summary}</span>}
      </button>
      <button type="button" className="eb-tile-x" aria-label={`Remove ${name}`} title="Remove" onClick={onRemove}>
        <Icon name="close" />
      </button>
    </span>
  );
}

/** The fixed tile on the columns that stands for all measures. It cannot be moved or removed. */
export function MeasuresTile({ count, expanded, onToggle }: { count: number; expanded: boolean; onToggle: () => void }) {
  return (
    <button type="button" className={`eb-tile measures${expanded ? " open" : ""}`} aria-expanded={expanded} onClick={onToggle}>
      <Icon name={expanded ? "caret" : "chevron"} />
      <b>Measures</b>
      {count > 0 && <span className="eb-tile-sum">{count} selected</span>}
    </button>
  );
}

/** The tile under the pointer while dragging. */
export function TileGhost({ label }: { label: string }) {
  return (
    <span className="eb-tile ghost">
      <Icon name="chevron" />
      <b>{label}</b>
    </span>
  );
}

/**
 * A zone tiles are dropped into: a card with a title bar like the tables of the
 * Reports page (.rb-card, .rb-card-head). `panel` shows below the tiles (the
 * measures in "Columns"); a dimension tile opens its members in a popover.
 * `accepts` is true while a dimension is being dragged.
 */
export function DropZone({
  zone,
  label,
  hint,
  accepts,
  extra,
  panel,
  children,
}: {
  zone: Zone;
  label: string;
  /** Shown while the zone holds no dimension. */
  hint?: string;
  accepts: boolean;
  /** Control at the right end of the title bar (the "Nonempty" switch). */
  extra?: React.ReactNode;
  /** The members of the opened tile, below the tiles. */
  panel?: React.ReactNode;
  children: React.ReactNode;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: `zone:${zone}`, data: { type: "zone", zone } satisfies DropData });
  return (
    <section ref={setNodeRef} aria-label={label} className={`rb-card eb-zone${accepts ? " accepts" : ""}${isOver && accepts ? " over" : ""}`}>
      <div className="rb-card-head">
        <span>{label}</span>
        {extra}
      </div>
      <div className="eb-zone-tiles">
        {children}
        {hint && <span className="eb-zone-hint">{hint}</span>}
      </div>
      {panel}
    </section>
  );
}

/** The area of the unused dimensions. Dropping a tile from a zone here removes it. */
export function ListDrop({ accepts, children }: { accepts: boolean; children: React.ReactNode }) {
  const { setNodeRef, isOver } = useDroppable({ id: "zone:list", data: { type: "zone", zone: "list" } satisfies DropData });
  return (
    <div ref={setNodeRef} className={`eb-dimlist${accepts ? " accepts" : ""}${isOver && accepts ? " over" : ""}`}>
      {children}
    </div>
  );
}

/** A switch with its label in front ("Nonempty", "Auto refresh", "Stacked" …). */
export function Switch({ label, checked, onChange, title }: { label: string; checked: boolean; onChange: (next: boolean) => void; title?: string }) {
  return (
    <button type="button" role="switch" aria-checked={checked} className="eb-switch" title={title} onClick={() => onChange(!checked)}>
      <span>{label}</span>
      <i aria-hidden="true" />
    </button>
  );
}
