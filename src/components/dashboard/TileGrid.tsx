"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChartIcon } from "@/components/report/ChartIcon";
import { CubeView } from "@/components/report/CubeView";
import type { CubeResult } from "@/lib/cube/engine";
import {
  bottomOf,
  compact,
  GRID_METRICS,
  gridColWidth,
  gridHeightPx,
  NEW_TILE,
  newTileId,
  reflowForWidth,
  settle,
  tileBoxPx,
  tileMinCols,
  type Box,
  type Placed,
  type TileWidthHint,
} from "@/lib/dashboard/grid";
import { widgetOf, type HomeSectionKey } from "@/lib/dashboard/home-sections";
import type { AxisOptions, ChartKind, SeriesStyles } from "@/lib/report/editor/builder/spec";
import { renderMarkdown } from "@/lib/report/markdown";

export { bottomOf, compact, NEW_TILE, newTileId, settle, type Box, type Placed };

/**
 * The tile grid of the dashboards and of the personal start page: saved reports
 * and widgets placed on a strict 12-column grid (`ROW = 72`, `GAP = 12`).
 *
 * Saved layout === rendered layout: neither normal view nor edit mode alters
 * stored tile positions or heights (`fitLayout` and the full-width `lift`/`slack`
 * offset were removed so every tile stays strictly on the grid rhythm and
 * adjacent tiles always have exactly `GAP` px between them). Empty grid cells
 * (holes) stay in place without pulling neighbours off their rows.
 *
 * On narrow screens (`< 760px`) tiles stack in reading order with the same
 * `GAP`; between 760px and full desktop width, `reflowForWidth` wraps tiles
 * only when a tile would fall below its minimum readable width, using the exact
 * same grid units.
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
  series?: SeriesStyles;
  result?: CubeResult;
  error?: string;
  /** Reports written as text cannot be shown as a tile; they are linked instead. */
  linkOnly?: boolean;
  /** A widget of the start page (`report` is "@<key>"); its content comes from `widgets`. */
  widget?: HomeSectionKey;
};

export type AvailableReport = { slug: string; title: string; chart?: ChartKind; cubeLabel?: string };

/** `minW`/`minH`: smallest grid span while resizing. */
type Drag = { id: string; mode: "move" | "resize"; startX: number; startY: number; from: Box; to: Box; dx: number; dy: number; minW: number; minH: number };

/** The data type of a report dragged from a list onto the grid (its slug). */
export const REPORT_DRAG = "application/x-cockpit-report";

const COLS = GRID_METRICS.cols;
const ROW = GRID_METRICS.row;
const GAP = GRID_METRICS.gap;
const MIN_W = GRID_METRICS.minW;
const MIN_H = GRID_METRICS.minH;
const NARROW = GRID_METRICS.narrow;
const CHART_MIN_PX = GRID_METRICS.chartMinPx;

/** Measures the vertical chrome (padding, borders, header, subtitle) of a report tile so charts fill the remaining height cleanly. */
function measureChrome(el: HTMLElement): number {
  const cs = getComputedStyle(el);
  let chrome =
    parseFloat(cs.paddingTop) +
    parseFloat(cs.paddingBottom) +
    parseFloat(cs.borderTopWidth) +
    parseFloat(cs.borderBottomWidth);
  for (const child of Array.from(el.children) as HTMLElement[]) {
    if (child.classList.contains("db-content") || child.classList.contains("db-resize")) continue;
    const ccs = getComputedStyle(child);
    chrome += child.getBoundingClientRect().height + parseFloat(ccs.marginTop) + parseFloat(ccs.marginBottom);
  }
  return Math.ceil(chrome);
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
  widgets,
  noScroll = false,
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
  /** The start page widgets, rendered by the page; a tile with `report: "@<key>"` shows one. */
  widgets?: Partial<Record<HomeSectionKey, React.ReactNode>>;
  /** Start page mode: adapts responsive card internals and wraps into fewer columns when tight. */
  noScroll?: boolean;
}) {
  const [drag, setDrag] = useState<Drag | null>(null);
  /** The report tile shown in full screen (its id), or null. */
  const [full, setFull] = useState<string | null>(null);
  /** The full screen is shrinking back into its tile before it is removed. */
  const [closing, setClosing] = useState(false);
  const fullCard = useRef<HTMLElement>(null);
  const tileEls = useRef(new Map<string, HTMLElement>());

  /**
   * The full screen grows out of its tile and shrinks back into it (FLIP): the
   * card is laid out at full size and animated, by transform only, from the
   * tile's box to its own. Duration --slow, curve --ease (motion rules).
   */
  function morph(card: HTMLElement, tileId: string, direction: "open" | "close"): Animation | null {
    const tileEl = tileEls.current.get(tileId);
    if (!tileEl || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return null;
    const from = tileEl.getBoundingClientRect();
    const to = card.getBoundingClientRect();
    const inTile = `translate(${from.left - to.left}px, ${from.top - to.top}px) scale(${from.width / to.width}, ${from.height / to.height})`;
    const frames = [{ transform: inTile }, { transform: "none" }];
    return card.animate(direction === "open" ? frames : frames.reverse(), { duration: 480, easing: "cubic-bezier(0.22, 1, 0.36, 1)", fill: "both" });
  }

  useLayoutEffect(() => {
    if (full && fullCard.current) morph(fullCard.current, full, "open");
  }, [full]);

  const closeFull = () => {
    if (!full || closing) return;
    const animation = fullCard.current ? morph(fullCard.current, full, "close") : null;
    if (!animation) {
      setFull(null);
      return;
    }
    setClosing(true);
    animation.onfinish = () => {
      setFull(null);
      setClosing(false);
    };
  };
  // the Escape handler always calls the current closeFull (it sees `closing`)
  const closeRef = useRef(closeFull);
  closeRef.current = closeFull;
  const [fullH, setFullH] = useState(600);
  useEffect(() => {
    if (!full) return;
    const fit = () => setFullH(Math.max(240, window.innerHeight - 170));
    fit();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && closeRef.current();
    window.addEventListener("resize", fit);
    window.addEventListener("keydown", onKey);
    document.documentElement.classList.add("db-full-open");
    return () => {
      window.removeEventListener("resize", fit);
      window.removeEventListener("keydown", onKey);
      document.documentElement.classList.remove("db-full-open");
    };
  }, [full]);
  const fullTile = full ? tiles.find((t) => t.id === full) : undefined;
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
    let lastWidth = node.clientWidth;
    let resizeFrame = 0;
    const ro = new ResizeObserver(() => {
      const nextWidth = node.clientWidth;
      if (nextWidth === lastWidth) return;
      lastWidth = nextWidth;
      // Snap tiles immediately when the container width changes (window resize
      // or start page sidebar toggle) so charts resize once without jank or overflow.
      node.classList.add("resizing");
      cancelAnimationFrame(resizeFrame);
      resizeFrame = requestAnimationFrame(() => {
        resizeFrame = requestAnimationFrame(() => node.classList.remove("resizing"));
      });
      setWidth(nextWidth);
    });
    ro.observe(node);
    setWidth(lastWidth);
    const frame = requestAnimationFrame(() => requestAnimationFrame(() => setReady(true)));
    return () => {
      ro.disconnect();
      cancelAnimationFrame(frame);
      cancelAnimationFrame(resizeFrame);
      node.classList.remove("resizing");
    };
  }, []);

  const narrow = width > 0 && width < NARROW;
  const col = gridColWidth(width);
  const px = (b: Box) => tileBoxPx(b, col);
  const byId = useMemo(() => new Map(tiles.map((t) => [t.id, t])), [tiles]);
  const widthHints = useMemo(() => {
    const m = new Map<string, TileWidthHint>();
    for (const t of tiles) {
      m.set(t.id, { chart: t.chart, linkOnly: t.linkOnly, error: t.error, title: t.title, columnCount: t.result?.columnMeta.length });
    }
    return m;
  }, [tiles]);

  const target = drag?.to ?? incoming;
  // Measured header/subtitle chrome (px) for sizing ECharts inside report tiles only; never alters tile grid geometry.
  const [chromes, setChromes] = useState<Record<string, number>>({});

  // Saved layout === rendered layout at desktop width.
  // Only when tight (below a tile's min readable width, `noScroll`, outside edit mode) does `reflowForWidth`
  // wrap into fewer columns on the exact same ROW/GAP grid.
  const shown = !editing && !drag && noScroll && !narrow ? reflowForWidth(layout, widthHints, col) : layout;

  // Same row count in edit and normal view (at rest); only while actively dragging/dropping does the board
  // expand below `target` so tiles can be dropped onto new rows at the bottom.
  const rows = Math.max(bottomOf(shown), target ? target.y + target.h : 0, drag || incoming ? bottomOf(shown) + 2 : 0, 1);

  // ── Dragging a tile: move by the title bar, resize by the corner ──────────
  function begin(e: React.PointerEvent, tile: Placed, mode: Drag["mode"]) {
    if (!editing || narrow || e.button !== 0) return;
    e.preventDefault();
    const from = { x: tile.x, y: tile.y, w: tile.w, h: tile.h };
    const minW = mode === "resize" ? tileMinCols(tile, widthHints.get(tile.id), col) : MIN_W;
    setDrag({ id: tile.id, mode, startX: e.clientX, startY: e.clientY, from, to: from, dx: 0, dy: 0, minW, minH: MIN_H });
  }

  // Measure only report-tile chrome (title bar + description + padding) so charts fill the tile height accurately.
  // Never resizes tiles and never calls `onLayout`.
  useEffect(() => {
    if (narrow || drag || width === 0) return;
    let raf = 0;
    let dead = false;
    const run = () => {
      if (dead) return;
      const nextChromes: Record<string, number> = {};
      for (const place of layout) {
        if (widgetOf(place.report)) continue;
        const el = tileEls.current.get(place.id);
        const tile = byId.get(place.id);
        nextChromes[place.id] = el ? measureChrome(el) : tile?.description ? 150 : 116;
      }
      setChromes((prev) =>
        Object.keys(nextChromes).every((k) => prev[k] === nextChromes[k]) && Object.keys(prev).length === Object.keys(nextChromes).length
          ? prev
          : nextChromes,
      );
    };
    const schedule = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(run);
    };
    schedule();

    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
    if (ro) {
      for (const place of layout) {
        if (widgetOf(place.report)) continue;
        const el = tileEls.current.get(place.id);
        if (!el) continue;
        for (const child of Array.from(el.children) as HTMLElement[]) {
          if (child.tagName === "HEADER" || child.classList.contains("sub")) ro.observe(child);
        }
      }
    }
    void document.fonts?.ready.then(schedule);

    return () => {
      dead = true;
      cancelAnimationFrame(raf);
      ro?.disconnect();
    };
  }, [editing, narrow, drag, width, layout, byId]);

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
            : { ...d.from, w: Math.min(Math.max(d.minW, d.from.w + cx), COLS - d.from.x), h: Math.max(d.minH, d.from.h + cy) };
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
  function cellAt(e: React.DragEvent, size: { w: number; h: number } = NEW_TILE): Box | null {
    const node = grid.current;
    if (!node || col <= 0) return null;
    const r = node.getBoundingClientRect();
    const x = Math.min(Math.max(0, Math.floor((e.clientX - r.left) / (col + GAP)) - Math.floor(size.w / 2) + 1), COLS - size.w);
    const y = Math.max(0, Math.floor((e.clientY - r.top) / (ROW + GAP)));
    return { x, y, ...size };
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
    // a widget lands in its own size (full width), a report in the default size
    const widget = report ? widgetOf(report) : undefined;
    const cell = cellAt(e, widget ? { w: COLS, h: widget.h } : NEW_TILE);
    setIncoming(null);
    if (!report || !cell) return;
    const tile = { id: newTileId(), report, ...cell };
    onLayout(settle([...layout, tile], tile), true);
  }
  function onDragLeave(e: React.DragEvent) {
    // only when the pointer really leaves the grid, not when it moves onto a child
    if (!grid.current?.contains(e.relatedTarget as Node | null)) setIncoming(null);
  }

  const ordered = narrow ? [...shown].sort((a, b) => a.y - b.y || a.x - b.x) : shown;

  return (
    <div
      ref={grid}
      className={`db-grid${noScroll ? " noscroll" : ""}${editing ? " editing" : ""}${narrow ? " narrow" : ""}${drag ? " dragging" : ""}${incoming ? " receiving" : ""}${ready ? " ready" : ""}`}
      style={narrow ? undefined : { height: gridHeightPx(rows) }}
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
        // Exact grid box: no lift/slack deviation in any mode
        const box = px(dragged && dragged.mode === "resize" ? dragged.to : place);
        const style = narrow ? undefined : dragged && dragged.mode === "move" ? { ...box, transform: `translate(${dragged.dx}px, ${dragged.dy}px)` } : box;
        const remove = (label: string) =>
          editing && (
            <button
              type="button"
              className="btn small db-remove"
              aria-label={`${label} entfernen`}
              disabled={busy}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={() => onLayout(layout.filter((t) => t.id !== place.id), true)}
            >
              Entfernen
            </button>
          );

        // A widget of the start page: its own section (which brings its cards and
        // heading), no card around it; the title bar to drag it only while editing.
        const widget = widgetOf(place.report);
        if (widget) {
          return (
            <div key={place.id} ref={(el) => { if (el) tileEls.current.set(place.id, el); else tileEls.current.delete(place.id); }} className={`db-tile db-widget${editing ? " editing" : ""}${dragged ? " dragged" : ""}`} style={style}>
              {editing && (
                <header className="db-widget-bar" title={`${widget.label} verschieben`} onPointerDown={(e) => begin(e, place, "move")}>
                  {/* the widget brings its own heading; this bar only moves and removes it */}
                  <span className="sr-only">{widget.label}</span>
                  {remove(widget.label)}
                </header>
              )}
              <div className="db-content">
                <div className="db-inner">{widgets?.[widget.key] ?? <p className="empty">Keine Daten.</p>}</div>
              </div>
              {editing && !narrow && <span className="db-resize" title="Größe ändern" onPointerDown={(e) => begin(e, place, "resize")} />}
            </div>
          );
        }

        // room for the content inside the tile: its grid height minus measured title bar, description and padding
        const chrome = chromes[place.id] ?? (tile?.description ? 150 : 116);
        const inner = narrow ? 240 : Math.max(CHART_MIN_PX, Math.floor(box.height - chrome));
        // a tile that was just dropped is computed by the server after the save
        const title = tile ? tile.title : "Wird geladen …";
        return (
          <section key={place.id} ref={(el) => { if (el) tileEls.current.set(place.id, el); else tileEls.current.delete(place.id); }} className={`card db-tile${dragged ? " dragged" : ""}${full === place.id ? " db-in-full" : ""}`} style={style}>
            <header onPointerDown={(e) => begin(e, place, "move")}>
              <h3>{title === null ? "Report nicht verfügbar" : editing || !tile ? title : <a href={`/reports/${place.report}`}>{title}</a>}</h3>
              {remove(title ?? "Kachel")}
              {!editing && tile?.result && tile.chart && (
                <button type="button" className="db-full-btn" title="Vollbild" aria-label={`${title} im Vollbild anzeigen`} onClick={() => setFull(place.id)}>
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5" />
                  </svg>
                </button>
              )}
            </header>
            {tile?.description && <div className="sub">{renderMarkdown(tile.description)}</div>}
            <div className="db-content">
              <div className="db-inner">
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
                  <CubeView result={tile.result} chart={tile.chart} height={inner} labels={tile.labels} axis={tile.axis} series={tile.series} />
                ) : null}
              </div>
            </div>
            {editing && !narrow && <span className="db-resize" title="Größe ändern" onPointerDown={(e) => begin(e, place, "resize")} />}
          </section>
        );
      })}
      {editing && layout.length === 0 && <p className="empty db-hint">{emptyHint}</p>}

      {/* Full screen of one report tile: overlay over the page, Escape or "×" closes it */}
      {fullTile?.result && fullTile.chart && (
        <div className={`db-full${closing ? " closing" : ""}`} role="dialog" aria-modal="true" aria-label={fullTile.title ?? "Report"} onClick={(e) => e.target === e.currentTarget && closeFull()}>
          <section ref={fullCard} className="card db-full-card">
            <header>
              <h3>
                <a href={`/reports/${fullTile.report}`}>{fullTile.title}</a>
              </h3>
              <button type="button" className="db-full-btn" title="Schließen (Esc)" aria-label="Vollbild schließen" autoFocus onClick={closeFull}>
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M6 6l12 12M18 6L6 18" />
                </svg>
              </button>
            </header>
            {fullTile.description && <div className="sub">{renderMarkdown(fullTile.description)}</div>}
            <div className="db-content">
              <CubeView result={fullTile.result} chart={fullTile.chart} height={fullH} labels={fullTile.labels} axis={fullTile.axis} series={fullTile.series} />
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
