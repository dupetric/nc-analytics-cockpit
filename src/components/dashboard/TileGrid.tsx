"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChartIcon } from "@/components/report/ChartIcon";
import { CubeView } from "@/components/report/CubeView";
import type { CubeResult } from "@/lib/cube/engine";
import type { AxisOptions, ChartKind, SeriesStyles } from "@/lib/report/editor/builder/spec";
import { renderMarkdown } from "@/lib/report/markdown";
import { widgetOf, type HomeSectionKey } from "@/lib/dashboard/home-sections";

/**
 * The tile grid of the dashboards and of the personal start page: saved reports
 * placed on 12 columns.
 *
 * While editing, the grid cells appear behind the tiles, a tile is moved by
 * dragging its title bar and resized by dragging its lower right corner. While
 * dragged a tile is half-transparent and an outline shows where it will land;
 * tiles in the way move down. A report dragged in from outside (the start page
 * sidebar, `REPORT_DRAG`) lands on the cell under the pointer. On the start page
 * a tile may also be a widget (`report: "@<key>"`, content from `widgets`).
 * Every change goes to `onLayout` at once; the owner saves it.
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
  series?: SeriesStyles;
  result?: CubeResult;
  error?: string;
  /** Reports written as text cannot be shown as a tile; they are linked instead. */
  linkOnly?: boolean;
  /** A widget of the start page (`report` is "@<key>"); its content comes from `widgets`. */
  widget?: HomeSectionKey;
};

export type AvailableReport = { slug: string; title: string; chart?: ChartKind; cubeLabel?: string };

export type Box = { x: number; y: number; w: number; h: number };
export type Placed = Box & { id: string; report: string };
/** `minW`/`minH`: smallest grid span so the tile stays readable without scrolling (resize only). */
type Drag = { id: string; mode: "move" | "resize"; startX: number; startY: number; from: Box; to: Box; dx: number; dy: number; minW: number; minH: number };

/** The data type of a report dragged from a list onto the grid (its slug). */
export const REPORT_DRAG = "application/x-cockpit-report";

const COLS = 12;
const ROW = 72;
const GAP = 12;
const MIN_W = 3;
const MIN_H = 2;
const NARROW = 760;
/** Minimum readable chart area (220px tall, 280px wide plus card padding). */
const CHART_MIN_PX = 220;
const CHART_MIN_W_PX = 328;
/** Report views with their own, natural height (they would scroll in a smaller tile). */
const NATURAL_KINDS: ChartKind[] = ["table", "kpi", "hbar", "gauge"];
/** Size of a newly added tile. */
export const NEW_TILE = { w: 6, h: 4 };

/** Smallest readable pixel width of a tile by widget or report kind. */
function tileMinPxW(place: Placed, tile: BoardTile | undefined): number {
  const widget = widgetOf(place.report);
  if (widget) return widget.minPxW;
  if (!tile?.chart || tile.linkOnly || tile.error || tile.title === null) return 260;
  if (tile.chart === "kpi") return 260;
  if (tile.chart === "gauge") return 300;
  if (tile.chart === "table") return Math.min(640, Math.max(320, (tile.result?.columnMeta.length ?? 2) * 95 + 120));
  return CHART_MIN_W_PX;
}

/** Smallest column span on the 12-column grid for a tile at the current column width. */
function tileMinCols(place: Placed, tile: BoardTile | undefined, colWidth: number): number {
  const widget = widgetOf(place.report);
  const base = widget ? widget.minW : MIN_W;
  if (colWidth <= 0) return base;
  const byPx = Math.ceil((tileMinPxW(place, tile) + GAP) / (colWidth + GAP));
  return Math.min(COLS, Math.max(MIN_W, base, byPx));
}

/**
 * Reflows tiles into fewer columns when the viewport gets too narrow to keep a
 * tile above its minimum readable width, without mutating the saved layout.
 */
function reflowForWidth(layout: Placed[], byId: Map<string, BoardTile>, colWidth: number): Placed[] {
  if (colWidth <= 0) return layout;
  let needsReflow = false;
  const widened = layout.map((place) => {
    const minCols = tileMinCols(place, byId.get(place.id), colWidth);
    if (place.w >= minCols) return place;
    needsReflow = true;
    // snap awkward spans so fewer columns fill the row evenly (e.g. 3 -> 2 -> 1)
    const w = minCols > 6 ? COLS : minCols === 5 ? 6 : minCols;
    return { ...place, w, x: Math.min(place.x, COLS - w) };
  });
  if (!needsReflow) return layout;
  const placed: Placed[] = [];
  for (const t of [...widened].sort((a, b) => a.y - b.y || a.x - b.x)) {
    // find the highest row where this widened tile fits cleanly
    const next = { ...t, x: Math.min(t.x, COLS - t.w), y: 0 };
    if (t.w < COLS) {
      // try placing left-to-right on the earliest row with space
      let found = false;
      for (let y = 0; !found; y++) {
        for (let x = 0; x <= COLS - t.w; x++) {
          const candidate = { ...next, x, y };
          if (!placed.some((p) => overlaps(p, candidate))) {
            next.x = x;
            next.y = y;
            found = true;
            break;
          }
        }
      }
    } else {
      next.x = 0;
      next.y = bottomOf(placed);
    }
    placed.push(next);
  }
  return compact(widened.map((t) => placed.find((p) => p.id === t.id)!));
}

/** Measures the vertical chrome (padding, borders, header, subtitle) of a tile without reading content height. */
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
  return compact(tiles.map((t) => done.find((d) => d.id === t.id)!));
}

/**
 * Lets every tile rise as far as it can without overlapping another (top to
 * bottom), so the board never shows empty rows between tiles. Returns `tiles`
 * itself when nothing moved.
 */
export function compact(tiles: Placed[]): Placed[] {
  const done: Placed[] = [];
  let moved = false;
  for (const t of [...tiles].sort((a, b) => a.y - b.y || a.x - b.x)) {
    const next = { ...t };
    while (next.y > 0 && !done.some((d) => overlaps(d, { ...next, y: next.y - 1 }))) next.y--;
    if (next.y !== t.y) moved = true;
    done.push(next);
  }
  return moved ? tiles.map((t) => done.find((d) => d.id === t.id)!) : tiles;
}

/**
 * Sizes the tiles to their content (`needs`: rows per tile id, measured):
 * a widget gets exactly the rows it needs, a report at least that many (it may
 * be larger, never so small that its content scrolls). Then closes the gaps.
 */
function fitLayout(layout: Placed[], needs: Record<string, number>): Placed[] {
  let changed = false;
  let next = layout;
  for (const place of layout) {
    const need = needs[place.id];
    if (!need) continue;
    const h = widgetOf(place.report) ? need : Math.max(place.h, need);
    if (h === place.h) continue;
    changed = true;
    const current = next.find((t) => t.id === place.id)!;
    // tiles below move by the same amount, so the arrangement keeps its shape
    const bottom = current.y + current.h;
    next = next.map((t) => (t.id === place.id ? { ...t, h } : t.y >= bottom ? { ...t, y: t.y + h - current.h } : t));
    next = settle(next, next.find((t) => t.id === place.id)!);
  }
  const packed = compact(next);
  return changed || packed !== layout ? packed : layout;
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
  /** Start page mode: tiles never show internal scrollbars and break into fewer columns when tight. */
  noScroll?: boolean;
}) {
  const [drag, setDrag] = useState<Drag | null>(null);
  /** The report tile shown in full screen (its id), or null. */
  const [full, setFull] = useState<string | null>(null);
  /** The full screen is shrinking back into its tile before it is removed. */
  const [closing, setClosing] = useState(false);
  const fullCard = useRef<HTMLElement>(null);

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
  const col = width > 0 ? (width - GAP * (COLS - 1)) / COLS : 0;
  const px = (b: Box) => ({ left: b.x * (col + GAP), top: b.y * (ROW + GAP), width: b.w * col + (b.w - 1) * GAP, height: b.h * ROW + (b.h - 1) * GAP });
  const byId = useMemo(() => new Map(tiles.map((t) => [t.id, t])), [tiles]);
  const target = drag?.to ?? incoming;
  // the measured rows each tile needs for its content (see minRows) and its measured chrome px
  const [needs, setNeeds] = useState<Record<string, number>>({});
  const [chromes, setChromes] = useState<Record<string, number>>({});
  // outside the edit mode the board breaks into fewer columns if tight (noScroll) and fits to its content
  const baseLayout = !editing && !drag && noScroll && !narrow ? reflowForWidth(layout, byId, col) : layout;
  const shown = editing || drag ? layout : fitLayout(baseLayout, needs);
  // Rows come in steps of ROW + GAP, so a widget is up to one step taller than its
  // content. Outside the edit mode a full-width widget is drawn at its content
  // height and everything below it moves up by the rest (`lift`), so no strip of
  // empty space shows under it. Full width only: then nothing can overlap.
  const [contentPx, setContentPx] = useState<Record<string, number>>({});
  const lift = new Map<string, number>();
  if (!editing && !drag) {
    const slack = shown
      .filter((t) => t.w === COLS && widgetOf(t.report) && contentPx[t.id])
      .map((t) => ({ bottom: t.y + t.h, px: Math.max(0, t.h * ROW + (t.h - 1) * GAP - contentPx[t.id]) }));
    for (const t of shown) lift.set(t.id, slack.filter((s) => s.bottom <= t.y).reduce((sum, s) => sum + s.px, 0));
  }
  const slackOf = (t: Placed) => (lift.size && t.w === COLS && widgetOf(t.report) && contentPx[t.id] ? Math.max(0, t.h * ROW + (t.h - 1) * GAP - contentPx[t.id]) : 0);
  const totalLift = shown.reduce((m, t) => (t.y + t.h === bottomOf(shown) ? Math.max(m, (lift.get(t.id) ?? 0) + slackOf(t)) : m), 0);
  const rows = Math.max(bottomOf(shown), target ? target.y + target.h : 0) + (editing ? 3 : 0);

  // ── The smallest height a tile may have: its content must never scroll ─────
  // Flexible charts need at least CHART_MIN_PX (220px) plus tile chrome;
  // widgets, tables, KPI tiles, gauges and horizontal bars need their natural content height.
  const tileEls = useRef(new Map<string, HTMLElement>());
  const rowsFor = (pxVal: number) => Math.max(MIN_H, Math.ceil((pxVal + GAP) / (ROW + GAP)));
  function measureTile(place: Placed): { rows: number; chrome: number; totalPx: number } {
    const el = tileEls.current.get(place.id);
    const tile = byId.get(place.id);
    const widget = widgetOf(place.report);
    if (!el) return { rows: MIN_H, chrome: tile?.description ? 150 : 116, totalPx: 0 };
    const chrome = measureChrome(el);
    if (!widget && tile?.chart && !NATURAL_KINDS.includes(tile.chart)) {
      const total = chrome + CHART_MIN_PX;
      return { rows: rowsFor(total), chrome, totalPx: total };
    }
    const innerEl = el.querySelector<HTMLElement>(".db-inner");
    let natural = innerEl ? Math.ceil(innerEl.getBoundingClientRect().height) : 0;
    // a horizontal bar chart is at least as tall as its bars need (see CubeView)
    if (tile?.chart === "hbar" && tile.result) {
      natural = Math.max(natural, Math.max(CHART_MIN_PX, Math.min(tile.result.rows.length, 30) * 30 + 60));
    }
    const total = chrome + natural;
    return { rows: rowsFor(total), chrome, totalPx: total };
  }

  // ── Dragging a tile: move by the title bar, resize by the corner ──────────
  function begin(e: React.PointerEvent, tile: Placed, mode: Drag["mode"]) {
    if (!editing || narrow || e.button !== 0) return;
    e.preventDefault();
    const from = { x: tile.x, y: tile.y, w: tile.w, h: tile.h };
    const minW = mode === "resize" ? tileMinCols(tile, byId.get(tile.id), col) : MIN_W;
    const minH = mode === "resize" ? measureTile(tile).rows : MIN_H;
    setDrag({ id: tile.id, mode, startX: e.clientX, startY: e.clientY, from, to: from, dx: 0, dy: 0, minW, minH });
  }

  // Measures what each tile needs and re-measures whenever inner content changes
  // (range switch, font load, responsive card wrapping). Observing `.db-inner`
  // avoids any ResizeObserver feedback loop with the outer `.db-tile` height.
  useEffect(() => {
    if (narrow || drag || width === 0) return;
    let raf = 0;
    let dead = false;
    const run = () => {
      if (dead) return;
      const measured: Record<string, number> = {};
      const nextChromes: Record<string, number> = {};
      const nextPx: Record<string, number> = {};
      for (const place of layout) {
        const m = measureTile(place);
        measured[place.id] = m.rows;
        nextChromes[place.id] = m.chrome;
        if (widgetOf(place.report) && m.totalPx > 0) nextPx[place.id] = m.totalPx;
      }
      setChromes((prev) => (layout.every((p) => prev[p.id] === nextChromes[p.id]) && Object.keys(prev).length === layout.length ? prev : nextChromes));
      setContentPx((prev) => (Object.keys(nextPx).every((k) => prev[k] === nextPx[k]) && Object.keys(prev).length === Object.keys(nextPx).length ? prev : nextPx));
      setNeeds((prev) => (layout.every((p) => prev[p.id] === measured[p.id]) && Object.keys(prev).length === layout.length ? prev : measured));
      if (!editing) return;
      const next = fitLayout(layout, measured);
      if (next !== layout) onLayout(next, false);
    };
    const schedule = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(run);
    };
    schedule();

    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
    if (ro) {
      for (const place of layout) {
        const el = tileEls.current.get(place.id);
        if (!el) continue;
        const innerEl = el.querySelector<HTMLElement>(".db-inner");
        if (innerEl) ro.observe(innerEl);
        // Report tile titles and descriptions wrap instead of truncating on the start page:
        // observe them too so chrome height updates cleanly when wrapping changes.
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
    // eslint-disable-next-line react-hooks/exhaustive-deps -- measured after arrangement, width or widget updates
  }, [editing, narrow, drag, width, layout, tiles, widgets]);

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
      style={narrow ? undefined : { height: Math.max(rows, 1) * (ROW + GAP) - GAP - totalLift }}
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
        const raw = px(dragged && dragged.mode === "resize" ? dragged.to : place);
        const box = { ...raw, top: raw.top - (lift.get(place.id) ?? 0), height: raw.height - slackOf(place) };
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

        // room for the content inside the tile: its height minus measured title bar, description and padding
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
