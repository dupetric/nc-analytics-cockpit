/**
 * Pure 12-column tile grid geometry and layout rules shared by `TileGrid`
 * (dashboards and personal start page) and check scripts.
 *
 * Two layout modes share the same 12-column coordinates (`COLS = 12`, `ROW = 72`,
 * `GAP = 12`) and `v: 3` storage format:
 * - `"grid"` (dashboards): strict integer cells `(x, y, w, h)` via `tileBoxPx`.
 * - `"packed"` (start page): widgets size to their measured content height while
 *   report tiles keep their user-chosen `h`, and `packTilesPx` packs every column
 *   with exact `GAP` spacing vertically and horizontally.
 *
 * PURE module: no React, no DOM.
 */

import { widgetOf } from "./home-sections";

export type Box = { x: number; y: number; w: number; h: number };
export type Placed = Box & { id: string; report: string };
export type TileRect = { left: number; top: number; width: number; height: number };
export type PackedTile = Placed & TileRect & {
  /** Whether height comes from measured content (widgets) rather than `h` grid rows. */
  autoHeight: boolean;
};
export type PackedLayout = {
  tiles: PackedTile[];
  /** Total pixel height of the packed board (0 when empty). */
  height: number;
};

export const GRID_METRICS = {
  cols: 12,
  row: 72,
  gap: 12,
  minW: 3,
  minH: 2,
  maxH: 24,
  maxY: 500,
  narrow: 760,
  chartMinPx: 220,
  chartMinWPx: 328,
} as const;

/** Size of a newly added tile. */
export const NEW_TILE = { w: 6, h: 4 } as const;

/** Left pixel offset of column `x` on the 12-column grid. */
export function tileLeftPx(x: number, colWidth: number): number {
  return x * (colWidth + GRID_METRICS.gap);
}

/** Pixel width of a tile spanning `w` columns. */
export function tileWidthPx(w: number, colWidth: number): number {
  return w * colWidth + (w - 1) * GRID_METRICS.gap;
}

/** Pixel height of a tile spanning `h` grid rows. */
export function tileHeightPx(h: number): number {
  const rows = Math.max(1, h);
  return rows * GRID_METRICS.row + (rows - 1) * GRID_METRICS.gap;
}

/** Pixel rectangle of a tile on the 12-column grid (single source of truth). */
export function tileBoxPx(b: Box, colWidth: number): TileRect {
  const { row, gap } = GRID_METRICS;
  return {
    left: tileLeftPx(b.x, colWidth),
    top: b.y * (row + gap),
    width: tileWidthPx(b.w, colWidth),
    height: tileHeightPx(b.h),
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

/** Whether two pixel rectangles overlap (touching edges do not overlap). */
export function rectsOverlap(a: TileRect, b: TileRect): boolean {
  return a.left < b.left + b.width && b.left < a.left + a.width && a.top < b.top + b.height && b.top < a.top + a.height;
}

/** Start-page widgets size to their content; report tiles keep their user-chosen `h`. */
export function isAutoHeightTile(tile: Pick<Placed, "report">): boolean {
  return widgetOf(tile.report) !== undefined;
}

/**
 * Effective pixel height of a tile in packed mode:
 * - auto-height widgets use their measured height when present, falling back to `tileHeightPx(tile.h)`;
 * - report tiles always keep their explicit grid height `tileHeightPx(tile.h)`.
 */
export function effectiveTileHeightPx(tile: Placed, measuredHeights: ReadonlyMap<string, number>): number {
  if (isAutoHeightTile(tile)) {
    const measured = measuredHeights.get(tile.id);
    if (measured !== undefined && Number.isFinite(measured) && measured > 0) return measured;
  }
  return tileHeightPx(tile.h);
}

/** Visual reading order (top to bottom, left to right), stable on ties. */
export function readingOrder(tiles: readonly Placed[]): Placed[] {
  return tiles
    .map((tile, index) => ({ tile, index }))
    .sort((a, b) => a.tile.y - b.tile.y || a.tile.x - b.tile.x || a.index - b.index)
    .map((entry) => entry.tile);
}

/**
 * Converts an ordered list of tiles (preserving each tile's `x`, `w`, `h`) into
 * non-overlapping integer grid coordinates compatible with `dashboardTileSchema`
 * (`y` in 0..500, `h` in 2..24) while preserving relative order across overlapping
 * columns. Complexity: O(N * COLS).
 */
export function assignGridRows(ordered: readonly Placed[]): Placed[] {
  const { cols, minH, maxH, maxY } = GRID_METRICS;
  const skyline = new Array<number>(cols).fill(0);
  return ordered.map((t) => {
    const w = Math.max(2, Math.min(cols, Math.round(t.w)));
    const x = Math.max(0, Math.min(cols - w, Math.round(t.x)));
    const h = Math.max(minH, Math.min(maxH, Math.round(t.h)));
    let y = 0;
    for (let c = x; c < x + w; c++) {
      if (skyline[c] > y) y = skyline[c];
    }
    const clampedY = Math.min(maxY, y);
    for (let c = x; c < x + w; c++) {
      skyline[c] = clampedY + h;
    }
    return { ...t, x, y: clampedY, w, h };
  });
}

/**
 * Packs tiles column-wise with exact `GAP` spacing vertically and horizontally,
 * preserving each tile's column span `(x, w)` and relative order `(y, x)`.
 *
 * Complexity: O(N log N + N * COLS) with COLS = 12.
 * Guarantees: zero overlaps, exact `GAP` between vertical column neighbors,
 * deterministic output, and idempotency when applied twice (directly or after
 * `assignGridRows`). Preserves the input array order in `tiles`.
 */
export function packTilesPx(
  tiles: readonly Placed[],
  measuredHeights: ReadonlyMap<string, number>,
  colWidth: number,
): PackedLayout {
  const { cols, gap } = GRID_METRICS;
  if (tiles.length === 0) return { tiles: [], height: 0 };

  const indexed = tiles.map((tile, index) => ({ tile, index }));
  indexed.sort((a, b) => a.tile.y - b.tile.y || a.tile.x - b.tile.x || a.index - b.index);

  const skyline = new Array<number>(cols).fill(-1);
  const result = new Array<PackedTile>(tiles.length);

  for (const { tile, index } of indexed) {
    const w = Math.max(1, Math.min(cols, Math.round(tile.w)));
    const x = Math.max(0, Math.min(cols - w, Math.round(tile.x)));
    let base = -1;
    for (let c = x; c < x + w; c++) {
      if (skyline[c] > base) base = skyline[c];
    }
    const top = base < 0 ? 0 : base + gap;
    const height = effectiveTileHeightPx(tile, measuredHeights);
    const bottom = top + height;
    for (let c = x; c < x + w; c++) {
      skyline[c] = bottom;
    }
    result[index] = {
      ...tile,
      x,
      w,
      left: tileLeftPx(x, colWidth),
      top,
      width: tileWidthPx(w, colWidth),
      height,
      autoHeight: isAutoHeightTile(tile),
    };
  }

  let totalHeight = 0;
  for (let c = 0; c < cols; c++) {
    if (skyline[c] > totalHeight) totalHeight = skyline[c];
  }

  return { tiles: result, height: totalHeight };
}

/**
 * Reorders tiles after dragging `movedId` to column `targetX` and visual top
 * `targetTopPx` (delta `dy` from drag start) in packed mode, returning updated
 * non-overlapping `Placed[]` that preserves the new visual arrangement.
 */
export function moveInPackedLayout(
  tiles: readonly Placed[],
  measuredHeights: ReadonlyMap<string, number>,
  colWidth: number,
  movedId: string,
  targetX: number,
  targetTopPx: number,
  dy: number,
): Placed[] {
  const current = tiles.find((t) => t.id === movedId);
  if (!current) return [...tiles];

  const packed = packTilesPx(tiles, measuredHeights, colWidth);
  const movedBox = packed.tiles.find((t) => t.id === movedId);
  if (!movedBox) return [...tiles];

  const w = Math.max(2, Math.min(GRID_METRICS.cols, Math.round(current.w)));
  const x = Math.max(0, Math.min(GRID_METRICS.cols - w, Math.round(targetX)));
  const sameSpan = x < current.x + w && current.x < x + w;

  // Compare the moved tile's leading edge against stationary tile midlines:
  // moving up -> top edge; moving down in overlapping columns -> bottom edge;
  // moving into a disjoint column -> top edge.
  const movedKey =
    sameSpan && dy > 0
      ? targetTopPx + movedBox.height
      : sameSpan && dy === 0
        ? movedBox.top + movedBox.height / 2
        : targetTopPx;

  const entries = packed.tiles.map((t, index) => {
    if (t.id === movedId) {
      return { tile: { ...current, x, w }, sortY: movedKey, sortX: x, index };
    }
    return { tile: tiles[index], sortY: t.top + t.height / 2, sortX: t.x, index };
  });

  entries.sort((a, b) => a.sortY - b.sortY || a.sortX - b.sortX || a.index - b.index);
  const assigned = assignGridRows(entries.map((e) => e.tile));
  const byId = new Map(assigned.map((t) => [t.id, t]));
  return tiles.map((t) => byId.get(t.id) ?? t);
}

/**
 * Resizes a tile in packed mode: auto-height widgets change width `w` only;
 * report tiles update both `w` and `h` (clamped to schema bounds).
 */
export function resizeInPackedLayout(
  tiles: readonly Placed[],
  resizedId: string,
  nextW: number,
  nextH?: number,
): Placed[] {
  const { cols, minW, minH, maxH } = GRID_METRICS;
  const ordered = readingOrder(tiles).map((t) => {
    if (t.id !== resizedId) return t;
    const w = Math.max(minW, Math.min(cols - t.x, Math.round(nextW)));
    const h =
      nextH !== undefined && !isAutoHeightTile(t)
        ? Math.max(minH, Math.min(maxH, Math.round(nextH)))
        : t.h;
    return { ...t, w, h };
  });
  const assigned = assignGridRows(ordered);
  const byId = new Map(assigned.map((t) => [t.id, t]));
  return tiles.map((t) => byId.get(t.id) ?? t);
}

/**
 * Inserts a newly dropped tile (from the sidebar) into a packed layout at its
 * column `newTile.x` and visual vertical drop coordinate `targetTopPx`.
 */
export function insertInPackedLayout(
  tiles: readonly Placed[],
  measuredHeights: ReadonlyMap<string, number>,
  colWidth: number,
  newTile: Placed,
  targetTopPx: number,
): Placed[] {
  const packed = packTilesPx(tiles, measuredHeights, colWidth);
  const w = Math.max(2, Math.min(GRID_METRICS.cols, Math.round(newTile.w)));
  const x = Math.max(0, Math.min(GRID_METRICS.cols - w, Math.round(newTile.x)));
  const clamped: Placed = { ...newTile, x, w };

  const entries = packed.tiles.map((t, index) => ({
    tile: tiles[index],
    sortY: t.top + t.height / 2,
    sortX: t.x,
    index,
  }));
  entries.push({ tile: clamped, sortY: Math.max(0, targetTopPx), sortX: x, index: tiles.length });
  entries.sort((a, b) => a.sortY - b.sortY || a.sortX - b.sortX || a.index - b.index);
  const assigned = assignGridRows(entries.map((e) => e.tile));
  const byId = new Map(assigned.map((t) => [t.id, t]));
  return [...tiles, clamped].map((t) => byId.get(t.id) ?? t);
}

/** Whether two layouts render identically in packed mode (same column, span, h, and pixel top). */
export function samePackedLayout(
  a: readonly Placed[],
  b: readonly Placed[],
  measuredHeights: ReadonlyMap<string, number>,
  colWidth: number,
): boolean {
  if (a.length !== b.length) return false;
  const pa = packTilesPx(a, measuredHeights, colWidth).tiles;
  const pb = new Map(packTilesPx(b, measuredHeights, colWidth).tiles.map((t) => [t.id, t]));
  return pa.every((ta) => {
    const tb = pb.get(ta.id);
    return tb !== undefined && ta.x === tb.x && ta.w === tb.w && ta.h === tb.h && Math.abs(ta.top - tb.top) < 0.5;
  });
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
