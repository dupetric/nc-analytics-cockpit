"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { ChartIcon } from "@/components/report/ChartIcon";
import { CubeView } from "@/components/report/CubeView";
import type { CubeResult } from "@/lib/cube/engine";
import type { AxisOptions, ChartKind } from "@/lib/report/editor/builder/spec";
import { renderMarkdown } from "@/lib/report/markdown";

/**
 * The tile grid of the dashboards and of the personal start page: saved reports
 * placed on 12 columns.
 *
 * While editing, the grid cells appear behind the tiles, a tile is moved by
 * dragging its title bar and resized by dragging its lower right corner. While
 * dragged a tile is half-transparent and an outline shows where it will land;
 * tiles in the way move down. A report dragged in from outside (the start page
 * sidebar, `REPORT_DRAG`) lands on the cell under the pointer. Every change goes
 * to `onLayout` at once; the owner saves it.
 *
 * On narrow screens the tiles are stacked in reading order and cannot be arranged.
 */

export type BoardTile = {
  id: string;
  report: string;
  x: number;
  y: number;
  w: number;
  h: number;
  /** null = the report no longer exists or is not visible to this viewer. */
  title: string | null;
  /** Markdown description of the report */
  description?: string;
  chart?: ChartKind;
  /** the chart options of the report (eazyBI: data labels, axes) */
  labels?: boolean;
  axis?: AxisOptions;
  result?: CubeResult;
  error?: string;
  /** Reports written as text cannot be shown as a tile; they are linked instead. */
  linkOnly?: boolean;
};

export type AvailableReport = { slug: string; title: string; chart?: ChartKind; cubeLabel?: string };

export type Box = { x: number; y: number; w: number; h: number };
export type Placed = Box & { id: string; report: string };
type Drag = { id: string; mode: "move" | "resize"; startX: number; startY: number; from: Box; to: Box; dx: number; dy: number };

/** The data type of a report dragged from a list onto the grid (its slug). */
export const REPORT_DRAG = "application/x-cockpit-report";

const COLS = 12;
const ROW = 72;
const GAP = 12;
const MIN_W = 3;
const MIN_H = 2;
const NARROW = 760;
/** Size of a newly added tile. */
export const NEW_TILE = { w: 6, h: 4 };

function overlaps(a: Box, b: Box): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

/** Puts `moved` where it was dropped and moves every tile in its way further down. */
export function settle(tiles: Placed[], moved: Placed): Placed[] {
  const done: Placed[] = [moved];
  const rest = tiles.filter((t) => t.id !== moved.id).sort((a, b) => a.y - b.y || a.x - b.x);
  for (const t of rest) {
    const next = { ...t };
    while (done.some((d) => overlaps(d, next))) next.y++;
    done.push(next);
  }
  return tiles.map((t) => done.find((d) => d.id === t.id)!);
}

/** A new tile id (`dashboardTileSchema`: 4–16 lowercase letters and digits). */
export function newTileId(): string {
  return Math.random().toString(36).slice(2, 10).padEnd(4, "0");
}

/** The first free row below every tile: where an added report goes. */
export function bottomOf(layout: Box[]): number {
  return layout.reduce((m, t) => Math.max(m, t.y + t.h), 0);
}

/**
 * The arrangement of a board while it is open: starts from the server's tiles
 * and follows them when the server sends new ones (after adding or removing).
 */
export function useBoardLayout(tiles: BoardTile[]) {
  const [layout, setLayout] = useState<Placed[]>(() => tiles.map(({ id, report, x, y, w, h }) => ({ id, report, x, y, w, h })));
  const serverKey = tiles.map((t) => `${t.id}:${t.x}:${t.y}:${t.w}:${t.h}`).join("|");
  useEffect(() => {
    setLayout(tiles.map(({ id, report, x, y, w, h }) => ({ id, report, x, y, w, h })));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- serverKey stands for the tiles
  }, [serverKey]);
  return [layout, setLayout] as const;
}

export function TileGrid({
  tiles,
  layout,
  editing,
  busy,
  onLayout,
  emptyHint,
}: {
  /** What the server computed for each tile (title, result …), by id. */
  tiles: BoardTile[];
  layout: Placed[];
  editing: boolean;
  busy: boolean;
  /** A new arrangement; `refresh` = the server must compute tiles again (added or removed). */
  onLayout: (next: Placed[], refresh: boolean) => void;
  /** Shown while editing an empty board. */
  emptyHint: string;
}) {
  const [drag, setDrag] = useState<Drag | null>(null);
  /** Where a report dragged in from outside would land. */
  const [incoming, setIncoming] = useState<Box | null>(null);
  const [width, setWidth] = useState(0);
  // tiles only glide to a new place after the first layout, not on page load
  const [ready, setReady] = useState(false);
  const grid = useRef<HTMLDivElement>(null);
  // the drag as of the last render, for the pointer-up handler
  const latest = useRef<Drag | null>(null);
  latest.current = drag;

  useEffect(() => {
    const node = grid.current;
    if (!node) return;
    const ro = new ResizeObserver(() => setWidth(node.clientWidth));
    ro.observe(node);
    setWidth(node.clientWidth);
    const frame = requestAnimationFrame(() => requestAnimationFrame(() => setReady(true)));
    return () => {
      ro.disconnect();
      cancelAnimationFrame(frame);
    };
  }, []);

  const narrow = width > 0 && width < NARROW;
  const col = width > 0 ? (width - GAP * (COLS - 1)) / COLS : 0;
  const px = (b: Box) => ({ left: b.x * (col + GAP), top: b.y * (ROW + GAP), width: b.w * col + (b.w - 1) * GAP, height: b.h * ROW + (b.h - 1) * GAP });
  const byId = useMemo(() => new Map(tiles.map((t) => [t.id, t])), [tiles]);
  const target = drag?.to ?? incoming;
  const rows = Math.max(bottomOf(layout), target ? target.y + target.h : 0) + (editing ? 3 : 0);

  // ── Dragging a tile: move by the title bar, resize by the corner ──────────
  function begin(e: React.PointerEvent, tile: Placed, mode: Drag["mode"]) {
    if (!editing || narrow || e.button !== 0) return;
    e.preventDefault();
    const from = { x: tile.x, y: tile.y, w: tile.w, h: tile.h };
    setDrag({ id: tile.id, mode, startX: e.clientX, startY: e.clientY, from, to: from, dx: 0, dy: 0 });
  }

  useEffect(() => {
    if (!drag) return;
    const stepX = col + GAP;
    const stepY = ROW + GAP;
    const move = (e: PointerEvent) => {
      setDrag((d) => {
        if (!d) return d;
        const dx = e.clientX - d.startX;
        const dy = e.clientY - d.startY;
        const cx = Math.round(dx / stepX);
        const cy = Math.round(dy / stepY);
        const to =
          d.mode === "move"
            ? { ...d.from, x: Math.min(Math.max(0, d.from.x + cx), COLS - d.from.w), y: Math.max(0, d.from.y + cy) }
            : { ...d.from, w: Math.min(Math.max(MIN_W, d.from.w + cx), COLS - d.from.x), h: Math.max(MIN_H, d.from.h + cy) };
        return { ...d, dx, dy, to };
      });
    };
    const end = () => {
      const d = latest.current;
      setDrag(null);
      if (d && (d.to.x !== d.from.x || d.to.y !== d.from.y || d.to.w !== d.from.w || d.to.h !== d.from.h)) {
        const current = layout.find((t) => t.id === d.id)!;
        onLayout(settle(layout, { ...current, ...d.to }), false);
      }
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one listener set per drag
  }, [drag?.id, drag?.mode, col]);

  // ── A report dragged in from outside (the start page sidebar) ─────────────
  function cellAt(e: React.DragEvent): Box | null {
    const node = grid.current;
    if (!node || col <= 0) return null;
    const r = node.getBoundingClientRect();
    const x = Math.min(Math.max(0, Math.floor((e.clientX - r.left) / (col + GAP)) - Math.floor(NEW_TILE.w / 2) + 1), COLS - NEW_TILE.w);
    const y = Math.max(0, Math.floor((e.clientY - r.top) / (ROW + GAP)));
    return { x, y, ...NEW_TILE };
  }
  const accepts = (e: React.DragEvent) => editing && !narrow && e.dataTransfer.types.includes(REPORT_DRAG);
  function onDragOver(e: React.DragEvent) {
    if (!accepts(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    const cell = cellAt(e);
    setIncoming((prev) => (cell && prev && prev.x === cell.x && prev.y === cell.y ? prev : cell));
  }
  function onDrop(e: React.DragEvent) {
    if (!accepts(e)) return;
    e.preventDefault();
    const report = e.dataTransfer.getData(REPORT_DRAG);
    const cell = cellAt(e);
    setIncoming(null);
    if (!report || !cell) return;
    const tile = { id: newTileId(), report, ...cell };
    onLayout(settle([...layout, tile], tile), true);
  }
  function onDragLeave(e: React.DragEvent) {
    // only when the pointer really leaves the grid, not when it moves onto a child
    if (!grid.current?.contains(e.relatedTarget as Node | null)) setIncoming(null);
  }

  const ordered = narrow ? [...layout].sort((a, b) => a.y - b.y || a.x - b.x) : layout;

  return (
    <div
      ref={grid}
      className={`db-grid${editing ? " editing" : ""}${narrow ? " narrow" : ""}${drag ? " dragging" : ""}${incoming ? " receiving" : ""}${ready ? " ready" : ""}`}
      style={narrow ? undefined : { height: Math.max(rows, 1) * (ROW + GAP) - GAP }}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {/* the grid cells behind the tiles, only while editing */}
      {editing &&
        !narrow &&
        col > 0 &&
        Array.from({ length: rows * COLS }, (_, i) => <i key={i} className="db-cell" style={px({ x: i % COLS, y: Math.floor(i / COLS), w: 1, h: 1 })} aria-hidden="true" />)}

      {target && col > 0 && <div className="db-target" style={px(target)} aria-hidden="true" />}

      {ordered.map((place) => {
        const tile = byId.get(place.id);
        // nothing can be placed before the width of the grid is known
        if (width === 0) return null;
        const dragged = drag?.id === place.id ? drag : null;
        const box = px(dragged && dragged.mode === "resize" ? dragged.to : place);
        const style = narrow ? undefined : dragged && dragged.mode === "move" ? { ...box, transform: `translate(${dragged.dx}px, ${dragged.dy}px)` } : box;
        // room for the content inside the tile: its height minus title bar and padding
        const inner = Math.max(120, (narrow ? 320 : box.height) - (tile?.description ? 124 : 100));
        // a tile that was just dropped is computed by the server after the save
        const title = tile ? tile.title : "Wird geladen …";
        return (
          <section key={place.id} className={`card db-tile${dragged ? " dragged" : ""}`} style={style}>
            <header onPointerDown={(e) => begin(e, place, "move")}>
              <h3>{title === null ? "Report nicht verfügbar" : editing || !tile ? title : <a href={`/reports/${place.report}`}>{title}</a>}</h3>
              {editing && (
                <button
                  type="button"
                  className="db-remove"
                  title="Entfernen"
                  aria-label={`${title ?? "Kachel"} entfernen`}
                  disabled={busy}
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={() => onLayout(layout.filter((t) => t.id !== place.id), true)}
                >
                  ×
                </button>
              )}
            </header>
            {tile?.description && <div className="sub">{renderMarkdown(tile.description)}</div>}
            <div className="db-content">
              {!tile ? null : tile.title === null ? (
                <p className="empty">Der Report wurde gelöscht, zurückgezogen oder ist für dich nicht sichtbar.</p>
              ) : tile.linkOnly ? (
                <a className="db-link" href={`/reports/${tile.report}`}>
                  <ChartIcon kind="text" />
                  Dieser Report enthält mehrere Bausteine. Öffnen →
                </a>
              ) : tile.error ? (
                <p className="empty">{tile.error}</p>
              ) : tile.result && tile.chart ? (
                <CubeView result={tile.result} chart={tile.chart} height={inner} labels={tile.labels} axis={tile.axis} />
              ) : null}
            </div>
            {editing && !narrow && <span className="db-resize" title="Größe ändern" onPointerDown={(e) => begin(e, place, "resize")} />}
          </section>
        );
      })}
      {editing && layout.length === 0 && <p className="empty db-hint">{emptyHint}</p>}
    </div>
  );
}
