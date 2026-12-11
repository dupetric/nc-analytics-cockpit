/**
 * Pure 12-column tile grid geometry and layout rules shared by `TileGrid`
 * (dashboards and personal start page) and check scripts.
 *
 * Invariant: every tile occupies exact integer grid cells `(x, y, w, h)` on a
 * single uniform grid (`COLS = 12`, `ROW = 72`, `GAP = 12`). There is no
 * content-driven height mutation and no lift/slack offset: saved layout ===
 * rendered layout at desktop width, and adjacent tiles always have exactly
 * `GAP` px between them horizontally and vertically.
 *
 * PURE module: no React, no DOM.
 */

import { widgetOf } from "./home-sections";

export type Box = { x: number; y: number; w: number; h: number };
export type Placed = Box & { id: string; report: string };

export const GRID_METRICS = {
  cols: 12,
  row: 72,
  gap: 12,
  minW: 3,
  minH: 2,
  narrow: 760,
  chartMinPx: 220,
  chartMinWPx: 328,
} as const;

/** Size of a newly added tile. */
export const NEW_TILE = { w: 6, h: 4 } as const;

/** Pixel rectangle of a tile on the 12-column grid (single source of truth). */
export function tileBoxPx(b: Box, colWidth: number): { left: number; top: number; width: number; height: number } {
  const { row, gap } = GRID_METRICS;
  return {
    left: b.x * (colWidth + gap),
    top: b.y * (row + gap),
    width: b.w * colWidth + (b.w - 1) * gap,
    height: b.h * row + (b.h - 1) * gap,
  };
}

/** Column width in pixels for a given grid container width. */
export function gridColWidth(gridWidth: number): number {
  if (gridWidth <= 0) return 0;
  return (gridWidth - GRID_METRICS.gap * (GRID_METRICS.cols - 1)) / GRID_METRICS.cols;
}

/** Total pixel height of a grid with `rows` rows. */
export function gridHeightPx(rows: number): number {
  const count = Math.max(rows, 1);
  return count * (GRID_METRICS.row + GRID_METRICS.gap) - GRID_METRICS.gap;
}

export function overlaps(a: Box, b: Box): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

/** The first free row below every tile: where an added tile goes. */
export function bottomOf(layout: Box[]): number {
  return layout.reduce((m, t) => Math.max(m, t.y + t.h), 0);
}

/** A new tile id (`dashboardTileSchema`: 4–16 lowercase letters and digits). */
export function newTileId(): string {
  return Math.random().toString(36).slice(2, 10).padEnd(4, "0");
}

/**
 * Lets every tile rise as far as it can without overlapping another (top to
 * bottom). Used only during edit-mode drag placement (`settle`) and narrow-width
 * reflow – NEVER applied to a saved layout on load or in normal view.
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

export type TileWidthHint = {
  chart?: string;
  linkOnly?: boolean;
  error?: string;
  title?: string | null;
  columnCount?: number;
};

/** Smallest readable pixel width of a tile by widget or report kind. */
export function tileMinPxW(place: Placed, hint: TileWidthHint | undefined): number {
  const widget = widgetOf(place.report);
  if (widget) return widget.minPxW;
  if (!hint?.chart || hint.linkOnly || hint.error || hint.title === null) return 260;
  if (hint.chart === "kpi") return 260;
  if (hint.chart === "gauge") return 300;
  if (hint.chart === "table") return Math.min(640, Math.max(320, (hint.columnCount ?? 2) * 95 + 120));
  return GRID_METRICS.chartMinWPx;
}

/** Smallest column span on the 12-column grid for a tile at the current column width. */
export function tileMinCols(place: Placed, hint: TileWidthHint | undefined, colWidth: number): number {
  const widget = widgetOf(place.report);
  const base = widget ? widget.minW : GRID_METRICS.minW;
  if (colWidth <= 0) return base;
  const byPx = Math.ceil((tileMinPxW(place, hint) + GRID_METRICS.gap) / (colWidth + GRID_METRICS.gap));
  return Math.min(GRID_METRICS.cols, Math.max(GRID_METRICS.minW, base, byPx));
}

/**
 * Reflows tiles into fewer columns ONLY when the viewport gets too narrow to
 * keep a tile above its minimum readable width, without mutating the saved
 * layout. At normal desktop width where every tile fits (`place.w >= minCols`),
 * returns `layout` 1:1 untouched (preserving exact positions, sizes and holes).
 * Reflowed layouts still use the exact same integer grid (`ROW`, `GAP`, `COLS`).
 */
export function reflowForWidth(layout: Placed[], hints: Map<string, TileWidthHint>, colWidth: number): Placed[] {
  if (colWidth <= 0) return layout;
  let needsReflow = false;
  const widened = layout.map((place) => {
    const minCols = tileMinCols(place, hints.get(place.id), colWidth);
    if (place.w >= minCols) return place;
    needsReflow = true;
    // snap awkward spans so fewer columns fill the row evenly (e.g. 3 -> 2 -> 1)
    const w = minCols > 6 ? GRID_METRICS.cols : minCols === 5 ? 6 : minCols;
    return { ...place, w, x: Math.min(place.x, GRID_METRICS.cols - w) };
  });
  if (!needsReflow) return layout;

  const placed: Placed[] = [];
  for (const t of [...widened].sort((a, b) => a.y - b.y || a.x - b.x)) {
    const next = { ...t, x: Math.min(t.x, GRID_METRICS.cols - t.w), y: 0 };
    if (t.w < GRID_METRICS.cols) {
      let found = false;
      for (let y = 0; !found; y++) {
        for (let x = 0; x <= GRID_METRICS.cols - t.w; x++) {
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
