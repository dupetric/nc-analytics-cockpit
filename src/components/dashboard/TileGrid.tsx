"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { ChartIcon } from "@/components/report/ChartIcon";
import { CubeView } from "@/components/report/CubeView";
import { downloadCsv, resultCsv } from "@/components/report/builder/csv";
import type { CubeResult } from "@/lib/cube/engine";
import {
  assignGridRows,
  bottomOf,
  compact,
  GRID_METRICS,
  gridColWidth,
  gridHeightPx,
  insertInPackedLayout,
  isAutoHeightTile,
  moveInPackedLayout,
  NEW_TILE,
  newTileId,
  packTilesPx,
  readingOrder,
  reflowForWidth,
  resizeInPackedLayout,
  samePackedLayout,
  settle,
  tileBoxPx,
  tileHeightPx,
  tileLeftPx,
  tileMinCols,
  tileWidthPx,
  type Box,
  type PackedTile,
  type Placed,
  type TileRect,
  type TileWidthHint,
} from "@/lib/dashboard/grid";
import { widgetOf, type HomeSectionKey } from "@/lib/dashboard/home-sections";
import type { AxisOptions, ChartKind, SeriesStyles } from "@/lib/report/editor/builder/spec";
import { renderMarkdown } from "@/lib/report/markdown";

export { assignGridRows, bottomOf, compact, NEW_TILE, newTileId, readingOrder, settle, type Box, type Placed };

/**
 * The tile grid of the dashboards and of the personal start page: saved reports
 * and widgets on a 12-column grid (`ROW = 72`, `GAP = 12`).
 *
 * Two explicit layout modes (`layoutMode`):
 * - `"grid"` (default, dashboards): strict integer cells `(x, y, w, h)` so saved
 *   layout === rendered layout at desktop width.
 * - `"packed"` (personal start page): widgets size to their live content height
 *   (measured via `ResizeObserver` before first paint), report tiles keep their
 *   user-chosen grid height `h`, and every column is packed with exact `GAP` px
 *   spacing vertically and horizontally (`packTilesPx`).
 *
 * On narrow screens (`< 760px`) tiles stack in reading order with the same `GAP`;
 * between 760px and desktop width, `reflowForWidth` widens tiles only when a tile
 * would fall below its minimum readable width.
 */

export type TileGridLayoutMode = "grid" | "packed";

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

/**
 * Whether a dashboard or start-page tile can be exported as CSV:
 * strictly for non-widget tiles (`!tile.report.startsWith("@")`) with a valid `result`
 * (never for `@widget`, link-only, errored, or empty tiles).
 */
export function canExportTileCsv(
  tile: Pick<BoardTile, "report" | "result" | "linkOnly" | "error"> | undefined,
): tile is Pick<BoardTile, "report" | "result" | "linkOnly" | "error"> & { result: CubeResult } {
  return Boolean(tile && !tile.report.startsWith("@") && !tile.linkOnly && !tile.error && tile.result);
}

/** Formats a tile's `CubeResult` as an Excel-compatible UTF-8/semicolon CSV string, or `null` if not exportable. */
export function tileCsvContent(
  tile: Pick<BoardTile, "report" | "result" | "linkOnly" | "error"> | undefined,
): string | null {
  if (!canExportTileCsv(tile)) return null;
  return resultCsv(tile.result);
}

/** `minW`/`minH`: smallest grid span while resizing. */
type Drag = {
  id: string;
  mode: "move" | "resize";
  widthOnly: boolean;
  startX: number;
  startY: number;
  from: Box;
  to: Box;
  fromTopPx: number;
  fromHeightPx: number;
  targetTopPx: number;
  dx: number;
  dy: number;
  minW: number;
  minH: number;
};

type IncomingDrop = {
  box: Box;
  targetTopPx: number;
};

/** The data type of a report dragged from a list onto the grid (its slug). */
export const REPORT_DRAG = "application/x-cockpit-report";

const COLS = GRID_METRICS.cols;
const ROW = GRID_METRICS.row;
const GAP = GRID_METRICS.gap;
const MIN_W = GRID_METRICS.minW;
const MIN_H = GRID_METRICS.minH;
const MAX_H = GRID_METRICS.maxH;
const NARROW = GRID_METRICS.narrow;
const CHART_MIN_PX = GRID_METRICS.chartMinPx;

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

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

/** Compositor-friendly positioning via `translate3d` (no layout-property transitions). */
function rectStyle(
  rect: TileRect,
  opts?: { autoHeight?: boolean; offsetX?: number; offsetY?: number },
): React.CSSProperties {
  const tx = rect.left + (opts?.offsetX ?? 0);
  const ty = rect.top + (opts?.offsetY ?? 0);
  return {
    transform: `translate3d(${tx}px, ${ty}px, 0)`,
    width: rect.width,
    ...(opts?.autoHeight ? {} : { height: rect.height }),
  };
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
  layoutMode = "grid",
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
  /** "grid" = strict integer cells (dashboards); "packed" = content-sized widgets packed column-wise (start page). */
  layoutMode?: TileGridLayoutMode;
}) {
  const tGrid = useTranslations("dashboard.tileGrid");
  const packedMode = layoutMode === "packed";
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

  useIsomorphicLayoutEffect(() => {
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
  const [incoming, setIncoming] = useState<IncomingDrop | null>(null);
  const [width, setWidth] = useState(0);
  // tiles only glide to a new place after the first measured paint, not on page load
  const [ready, setReady] = useState(false);
  const grid = useRef<HTMLDivElement>(null);
  // latest drag/layout/callbacks for the pointer-up handler
  const latest = useRef<Drag | null>(null);
  latest.current = drag;

  useIsomorphicLayoutEffect(() => {
    const node = grid.current;
    if (!node) return;
    let lastWidth = node.clientWidth;
    let obsFrame = 0;
    let resizeFrame = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(obsFrame);
      obsFrame = requestAnimationFrame(() => {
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
    });
    ro.observe(node);
    setWidth(lastWidth);
    return () => {
      ro.disconnect();
      cancelAnimationFrame(obsFrame);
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

  // Measured header/subtitle chrome (px) for sizing ECharts inside report tiles only; never alters tile grid geometry.
  const [chromes, setChromes] = useState<Record<string, number>>({});
  // Measured live border-box heights (px) of auto-height widget tiles in packed mode.
  const [measuredHeights, setMeasuredHeights] = useState<Record<string, number>>({});
  const [initialMeasured, setInitialMeasured] = useState(false);
  const syncPassesRef = useRef(0);

  // Only when tight (below a tile's min readable width, `noScroll`, outside edit mode) does `reflowForWidth`
  // wrap into fewer columns without mutating the saved layout.
  const shown = useMemo(
    () => (!editing && !drag && noScroll && !narrow ? reflowForWidth(layout, widthHints, col) : layout),
    [editing, drag, noScroll, narrow, layout, widthHints, col],
  );

  const measuredMap = useMemo(() => {
    const m = new Map<string, number>();
    for (const [id, h] of Object.entries(measuredHeights)) m.set(id, h);
    return m;
  }, [measuredHeights]);

  const packed = useMemo(
    () => (packedMode && !narrow ? packTilesPx(shown, measuredMap, col) : null),
    [packedMode, narrow, shown, measuredMap, col],
  );

  const packedById = useMemo(
    () => (packed ? new Map<string, PackedTile>(packed.tiles.map((t) => [t.id, t])) : null),
    [packed],
  );

  const hasUnmeasuredWidgets =
    packedMode &&
    !narrow &&
    width > 0 &&
    shown.some((place) => isAutoHeightTile(place) && measuredHeights[place.id] === undefined);

  // Keep tiles invisible only until the very first synchronous measurement settles, preventing initial layout shift.
  const measuring = packedMode && !narrow && width > 0 && !initialMeasured && hasUnmeasuredWidgets;

  const latestShownRef = useRef(shown);
  latestShownRef.current = shown;
  const latestLayoutRef = useRef(layout);
  latestLayoutRef.current = layout;
  const latestMeasuredRef = useRef(measuredMap);
  latestMeasuredRef.current = measuredMap;
  const latestOnLayoutRef = useRef(onLayout);
  latestOnLayoutRef.current = onLayout;

  const measureWidgets = useCallback(() => {
    const next: Record<string, number> = {};
    for (const place of latestShownRef.current) {
      if (!isAutoHeightTile(place)) continue;
      const el = tileEls.current.get(place.id);
      if (!el) continue;
      const h = Math.round(el.getBoundingClientRect().height * 10) / 10;
      next[place.id] = h;
    }
    setMeasuredHeights((prev) => {
      const keys = Object.keys(next);
      if (
        keys.length === Object.keys(prev).length &&
        keys.every((k) => prev[k] !== undefined && Math.abs(prev[k] - next[k]) < 0.25)
      ) {
        return prev;
      }
      return next;
    });
  }, []);

  const packedLayoutKey = shown.map((t) => `${t.id}:${t.w}`).join("|");

  // Measure widget heights synchronously before paint and observe live content changes
  // (range switch, alerts count, viewport resize, edit chrome, web fonts).
  useIsomorphicLayoutEffect(() => {
    if (!packedMode || narrow || width === 0) return;
    syncPassesRef.current = 0;
    measureWidgets();

    let dead = false;
    let raf = 0;
    const schedule = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        if (!dead) measureWidgets();
      });
    };

    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
    if (ro) {
      for (const place of latestShownRef.current) {
        if (!isAutoHeightTile(place)) continue;
        const el = tileEls.current.get(place.id);
        if (el) ro.observe(el);
      }
    }
    void document.fonts?.ready.then(schedule);

    return () => {
      dead = true;
      cancelAnimationFrame(raf);
      ro?.disconnect();
    };
  }, [packedMode, narrow, width, editing, packedLayoutKey, measureWidgets]);

  // Settle any child layout effects (such as balanced KPI rows) synchronously before first paint.
  useIsomorphicLayoutEffect(() => {
    if (!packedMode || narrow || width === 0 || hasUnmeasuredWidgets) return;
    if (syncPassesRef.current < 3) {
      syncPassesRef.current += 1;
      const next: Record<string, number> = {};
      let differs = false;
      for (const place of latestShownRef.current) {
        if (!isAutoHeightTile(place)) continue;
        const el = tileEls.current.get(place.id);
        if (!el) continue;
        const h = Math.round(el.getBoundingClientRect().height * 10) / 10;
        next[place.id] = h;
        const prevH = measuredHeights[place.id];
        if (prevH === undefined || Math.abs(prevH - h) >= 0.25) differs = true;
      }
      if (differs) {
        setMeasuredHeights(next);
        return;
      }
    }
    if (!initialMeasured) setInitialMeasured(true);
  }, [packedMode, narrow, width, hasUnmeasuredWidgets, measuredHeights, initialMeasured]);

  // Enable smooth transform transitions only after the first measured frame has painted.
  useEffect(() => {
    if (width === 0 || measuring) return;
    let inner = 0;
    const outer = requestAnimationFrame(() => {
      inner = requestAnimationFrame(() => setReady(true));
    });
    return () => {
      cancelAnimationFrame(outer);
      cancelAnimationFrame(inner);
    };
  }, [width, measuring]);

  // Compute drop/resize preview box (`targetRect`) and total board height / edit rows.
  const targetRect = useMemo<TileRect | null>(() => {
    if (col <= 0) return null;
    if (!packedMode) {
      const targetBox = drag?.to ?? incoming?.box ?? null;
      return targetBox ? tileBoxPx(targetBox, col) : null;
    }
    if (drag) {
      if (drag.mode === "move") {
        const preview = moveInPackedLayout(layout, measuredMap, col, drag.id, drag.to.x, drag.targetTopPx, drag.dy);
        const hit = packTilesPx(preview, measuredMap, col).tiles.find((t) => t.id === drag.id);
        return hit ? { left: hit.left, top: hit.top, width: hit.width, height: hit.height } : null;
      }
      const current = packedById?.get(drag.id);
      return {
        left: current ? current.left : tileLeftPx(drag.from.x, col),
        top: current ? current.top : drag.fromTopPx,
        width: tileWidthPx(drag.to.w, col),
        height: drag.widthOnly ? (current?.height ?? drag.fromHeightPx) : tileHeightPx(drag.to.h),
      };
    }
    if (incoming) {
      const preview = insertInPackedLayout(
        layout,
        measuredMap,
        col,
        { id: "__incoming__", report: "__preview__", ...incoming.box },
        incoming.targetTopPx,
      );
      const hit = packTilesPx(preview, measuredMap, col).tiles.find((t) => t.id === "__incoming__");
      return hit ? { left: hit.left, top: hit.top, width: hit.width, height: hit.height } : null;
    }
    return null;
  }, [col, packedMode, drag, incoming, layout, measuredMap, packedById]);

  const targetBox = drag?.to ?? incoming?.box ?? null;
  const { rows, boardHeight } = useMemo(() => {
    if (!packedMode) {
      const r = Math.max(bottomOf(shown), targetBox ? targetBox.y + targetBox.h : 0, drag || incoming ? bottomOf(shown) + 2 : 0, 1);
      return { rows: r, boardHeight: gridHeightPx(r) };
    }
    const contentHeight = packed ? packed.height : gridHeightPx(Math.max(bottomOf(shown), 1));
    const targetBottom = targetRect ? targetRect.top + targetRect.height : 0;
    const baseHeight = Math.max(contentHeight, targetBottom);
    const minEditRows = editing && shown.length === 0 ? 4 : 1;
    const contentRows = Math.max(minEditRows, Math.ceil((baseHeight + GAP) / (ROW + GAP)));
    const r = drag || incoming ? contentRows + 2 : contentRows;
    return {
      rows: r,
      boardHeight: editing ? Math.max(baseHeight, gridHeightPx(r)) : baseHeight,
    };
  }, [packedMode, shown, targetBox, drag, incoming, packed, targetRect, editing]);

  // ── Dragging a tile: move by the title bar, resize by the handle ──────────
  function begin(e: React.PointerEvent, tile: Placed, mode: Drag["mode"]) {
    if (!editing || narrow || e.button !== 0) return;
    e.preventDefault();
    const from = { x: tile.x, y: tile.y, w: tile.w, h: tile.h };
    const minW = mode === "resize" ? tileMinCols(tile, widthHints.get(tile.id), col) : MIN_W;
    const widthOnly = mode === "resize" && packedMode && isAutoHeightTile(tile);
    const packedTile = packedById?.get(tile.id);
    const fallbackBox = px(tile);
    const fromTopPx = packedTile ? packedTile.top : fallbackBox.top;
    const fromHeightPx = packedTile ? packedTile.height : fallbackBox.height;
    setDrag({
      id: tile.id,
      mode,
      widthOnly,
      startX: e.clientX,
      startY: e.clientY,
      from,
      to: from,
      fromTopPx,
      fromHeightPx,
      targetTopPx: fromTopPx,
      dx: 0,
      dy: 0,
      minW,
      minH: MIN_H,
    });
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
            : {
                ...d.from,
                w: Math.min(Math.max(d.minW, d.from.w + cx), COLS - d.from.x),
                h: d.widthOnly ? d.from.h : Math.min(MAX_H, Math.max(d.minH, d.from.h + cy)),
              };
        return { ...d, dx, dy, to, targetTopPx: d.fromTopPx + dy };
      });
    };
    const end = () => {
      const d = latest.current;
      setDrag(null);
      if (!d) return;
      const curLayout = latestLayoutRef.current;
      const commit = latestOnLayoutRef.current;
      if (packedMode) {
        const curMeasured = latestMeasuredRef.current;
        if (d.mode === "move") {
          const next = moveInPackedLayout(curLayout, curMeasured, col, d.id, d.to.x, d.targetTopPx, d.dy);
          if (!samePackedLayout(curLayout, next, curMeasured, col)) {
            commit(next, false);
          }
        } else if (d.to.w !== d.from.w || (!d.widthOnly && d.to.h !== d.from.h)) {
          commit(resizeInPackedLayout(curLayout, d.id, d.to.w, d.widthOnly ? undefined : d.to.h), false);
        }
        return;
      }
      if (d.to.x !== d.from.x || d.to.y !== d.from.y || d.to.w !== d.from.w || d.to.h !== d.from.h) {
        const current = curLayout.find((t) => t.id === d.id);
        if (current) commit(settle(curLayout, { ...current, ...d.to }), false);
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
  }, [drag?.id, drag?.mode, col, packedMode]);

  // ── A report or widget dragged in from outside (the start page sidebar) ───
  function dropAt(e: React.DragEvent, size: { w: number; h: number } = NEW_TILE): IncomingDrop | null {
    const node = grid.current;
    if (!node || col <= 0) return null;
    const r = node.getBoundingClientRect();
    const x = Math.min(Math.max(0, Math.floor((e.clientX - r.left) / (col + GAP)) - Math.floor(size.w / 2) + 1), COLS - size.w);
    const targetTopPx = Math.max(0, e.clientY - r.top);
    const y = Math.max(0, Math.floor(targetTopPx / (ROW + GAP)));
    return { box: { x, y, ...size }, targetTopPx };
  }
  const accepts = (e: React.DragEvent) => editing && !narrow && e.dataTransfer.types.includes(REPORT_DRAG);
  function onDragOver(e: React.DragEvent) {
    if (!accepts(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    const drop = dropAt(e);
    if (!drop) return;
    setIncoming((prev) =>
      prev &&
      prev.box.x === drop.box.x &&
      prev.box.y === drop.box.y &&
      Math.abs(prev.targetTopPx - drop.targetTopPx) < 12
        ? prev
        : drop,
    );
  }
  function onDrop(e: React.DragEvent) {
    if (!accepts(e)) return;
    e.preventDefault();
    const report = e.dataTransfer.getData(REPORT_DRAG);
    // a widget lands in its own size (full width), a report in the default size
    const widget = report ? widgetOf(report) : undefined;
    const drop = dropAt(e, widget ? { w: COLS, h: widget.h } : NEW_TILE);
    setIncoming(null);
    if (!report || !drop) return;
    const tile: Placed = { id: newTileId(), report, ...drop.box };
    if (packedMode) {
      onLayout(insertInPackedLayout(layout, measuredMap, col, tile, drop.targetTopPx), true);
    } else {
      onLayout(settle([...layout, tile], tile), true);
    }
  }
  function onDragLeave(e: React.DragEvent) {
    // only when the pointer really leaves the grid, not when it moves onto a child
    if (!grid.current?.contains(e.relatedTarget as Node | null)) setIncoming(null);
  }

  const ordered = narrow ? readingOrder(shown) : shown;

  return (
    <div
      ref={grid}
      className={`db-grid${noScroll ? " noscroll" : ""}${packedMode ? " packed" : ""}${measuring ? " measuring" : ""}${editing ? " editing" : ""}${narrow ? " narrow" : ""}${drag ? " dragging" : ""}${incoming ? " receiving" : ""}${ready ? " ready" : ""}`}
      style={narrow ? undefined : { height: boardHeight }}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {/* the grid cells behind the tiles, only while editing */}
      {editing &&
        !narrow &&
        col > 0 &&
        Array.from({ length: rows * COLS }, (_, i) => <i key={i} className="db-cell" style={px({ x: i % COLS, y: Math.floor(i / COLS), w: 1, h: 1 })} aria-hidden="true" />)}

      {targetRect && col > 0 && <div className="db-target" style={rectStyle(targetRect)} aria-hidden="true" />}

      {ordered.map((place) => {
        const tile = byId.get(place.id);
        // nothing can be placed before the width of the grid is known
        if (width === 0) return null;
        const dragged = drag?.id === place.id ? drag : null;
        const autoHeight = packedMode && isAutoHeightTile(place);

        let box: TileRect;
        if (packedMode) {
          const base = packedById?.get(place.id) ?? px(place);
          box =
            dragged && dragged.mode === "resize"
              ? {
                  left: base.left,
                  top: base.top,
                  width: tileWidthPx(dragged.to.w, col),
                  height: dragged.widthOnly ? base.height : tileHeightPx(dragged.to.h),
                }
              : { left: base.left, top: base.top, width: base.width, height: base.height };
        } else {
          box = px(dragged && dragged.mode === "resize" ? dragged.to : place);
        }

        const style = narrow
          ? undefined
          : dragged && dragged.mode === "move"
            ? rectStyle(box, { autoHeight, offsetX: dragged.dx, offsetY: dragged.dy })
            : rectStyle(box, { autoHeight });

        const remove = (label: string) =>
          editing && (
            <button
              type="button"
              className="btn small db-remove"
              aria-label={tGrid("removeAria", { label })}
              disabled={busy}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={() => {
                const remaining = layout.filter((t) => t.id !== place.id);
                onLayout(packedMode ? assignGridRows(readingOrder(remaining)) : remaining, true);
              }}
            >
              {tGrid("remove")}
            </button>
          );

        // A widget of the start page: its own section (which brings its cards and
        // heading), no card around it; the title bar to drag it only while editing.
        const widget = widgetOf(place.report);
        if (widget) {
          return (
            <div key={place.id} ref={(el) => { if (el) tileEls.current.set(place.id, el); else tileEls.current.delete(place.id); }} className={`db-tile db-widget${editing ? " editing" : ""}${dragged ? " dragged" : ""}`} style={style}>
              {editing && (
                <header className="db-widget-bar" title={tGrid("moveWidgetTitle", { label: widget.label })} onPointerDown={(e) => begin(e, place, "move")}>
                  {/* the widget brings its own heading; this bar only moves and removes it */}
                  <span className="sr-only">{widget.label}</span>
                  {remove(widget.label)}
                </header>
              )}
              <div className="db-content">
                <div className="db-inner">{widgets?.[widget.key] ?? <p className="empty">{tGrid("noData")}</p>}</div>
              </div>
              {editing && !narrow && (
                <span
                  className={`db-resize${autoHeight ? " db-resize-w" : ""}`}
                  title={autoHeight ? tGrid("resizeWidth") : tGrid("resizeTile")}
                  aria-label={autoHeight ? tGrid("resizeWidth") : tGrid("resizeTile")}
                  onPointerDown={(e) => begin(e, place, "resize")}
                />
              )}
            </div>
          );
        }

        // room for the content inside the tile: its grid height minus measured title bar, description and padding
        const chrome = chromes[place.id] ?? (tile?.description ? 150 : 116);
        const inner = narrow ? 240 : Math.max(CHART_MIN_PX, Math.floor(box.height - chrome));
        // a tile that was just dropped is computed by the server after the save
        const title = tile ? tile.title : tGrid("loading");
        const reportHref = `/reports/${encodeURIComponent(place.report)}`;
        const canCsv = !editing && canExportTileCsv(tile);
        const canOpenReport = !editing && Boolean(tile && tile.title !== null && !tile.report.startsWith("@"));
        const canFullscreen = !editing && Boolean(tile?.result && tile.chart);
        const actionTitle = title ?? place.report;
        return (
          <section key={place.id} ref={(el) => { if (el) tileEls.current.set(place.id, el); else tileEls.current.delete(place.id); }} className={`card db-tile${dragged ? " dragged" : ""}${full === place.id ? " db-in-full" : ""}`} style={style}>
            <header onPointerDown={(e) => begin(e, place, "move")}>
              <h3>{title === null ? tGrid("unavailable") : editing || !tile ? title : <a href={reportHref}>{title}</a>}</h3>
              {remove(title ?? tGrid("tileFallback"))}
              {!editing && (canCsv || canOpenReport || canFullscreen) && (
                <div style={{ display: "inline-flex", alignItems: "center", gap: 4, flex: "none" }}>
                  {canCsv && (
                    <button
                      type="button"
                      className="db-full-btn"
                      title={tGrid("exportCsv")}
                      aria-label={tGrid("exportCsvAria", { title: actionTitle })}
                      onClick={() => downloadCsv(actionTitle, tile!.result!)}
                    >
                      <svg viewBox="0 0 24 24" aria-hidden="true">
                        <path d="M12 3v12M7 10l5 5 5-5M5 21h14" />
                      </svg>
                    </button>
                  )}
                  {canOpenReport && (
                    <a
                      className="db-full-btn"
                      href={reportHref}
                      title={tGrid("openReport")}
                      aria-label={tGrid("openReportAria", { title: actionTitle })}
                      style={{ textDecoration: "none" }}
                    >
                      <svg viewBox="0 0 24 24" aria-hidden="true">
                        <path d="M7 17L17 7M9 7h8v8" />
                      </svg>
                    </a>
                  )}
                  {canFullscreen && (
                    <button
                      type="button"
                      className="db-full-btn"
                      title={tGrid("fullscreen")}
                      aria-label={tGrid("fullscreenAria", { title: actionTitle })}
                      onClick={() => setFull(place.id)}
                    >
                      <svg viewBox="0 0 24 24" aria-hidden="true">
                        <path d="M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5" />
                      </svg>
                    </button>
                  )}
                </div>
              )}
            </header>
            {tile?.description && <div className="sub">{renderMarkdown(tile.description)}</div>}
            <div className="db-content">
              <div className="db-inner">
                {!tile ? null : tile.title === null ? (
                  <p className="empty">{tGrid("unavailableHint")}</p>
                ) : tile.linkOnly ? (
                  <a className="db-link" href={`/reports/${encodeURIComponent(tile.report)}`}>
                    <ChartIcon kind="text" />
                    {tGrid("multiWidgetOpen")}
                  </a>
                ) : tile.error ? (
                  <p className="empty">{tile.error}</p>
                ) : tile.result && tile.chart ? (
                  <CubeView result={tile.result} chart={tile.chart} height={inner} labels={tile.labels} axis={tile.axis} series={tile.series} />
                ) : null}
              </div>
            </div>
            {editing && !narrow && (
              <span
                className="db-resize"
                title={tGrid("resizeTile")}
                aria-label={tGrid("resizeTile")}
                onPointerDown={(e) => begin(e, place, "resize")}
              />
            )}
          </section>
        );
      })}
      {editing && layout.length === 0 && <p className="empty db-hint">{emptyHint}</p>}

      {/* Full screen of one report tile: overlay over the page, Escape or "×" closes it */}
      {fullTile?.result && fullTile.chart && (
        <div className={`db-full${closing ? " closing" : ""}`} role="dialog" aria-modal="true" aria-label={fullTile.title ?? tGrid("reportFallback")} onClick={(e) => e.target === e.currentTarget && closeFull()}>
          <section ref={fullCard} className="card db-full-card">
            <header>
              <h3>
                <a href={`/reports/${encodeURIComponent(fullTile.report)}`}>{fullTile.title}</a>
              </h3>
              <div style={{ display: "inline-flex", alignItems: "center", gap: 4, flex: "none" }}>
                {canExportTileCsv(fullTile) && (
                  <button
                    type="button"
                    className="db-full-btn"
                    title={tGrid("exportCsv")}
                    aria-label={tGrid("exportCsvAria", { title: fullTile.title ?? fullTile.report })}
                    onClick={() => downloadCsv(fullTile.title ?? fullTile.report, fullTile.result)}
                  >
                    <svg viewBox="0 0 24 24" aria-hidden="true">
                      <path d="M12 3v12M7 10l5 5 5-5M5 21h14" />
                    </svg>
                  </button>
                )}
                <a
                  className="db-full-btn"
                  href={`/reports/${encodeURIComponent(fullTile.report)}`}
                  title={tGrid("openReport")}
                  aria-label={tGrid("openReportAria", { title: fullTile.title ?? fullTile.report })}
                  style={{ textDecoration: "none" }}
                >
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M7 17L17 7M9 7h8v8" />
                  </svg>
                </a>
                <button type="button" className="db-full-btn" title={tGrid("closeFullscreenTitle")} aria-label={tGrid("closeFullscreen")} autoFocus onClick={closeFull}>
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M6 6l12 12M18 6L6 18" />
                  </svg>
                </button>
              </div>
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
