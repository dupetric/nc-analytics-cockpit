/**
 * Hierarchy navigation for cube queries: drill-down, drill-up and drill-across.
 *
 * Operates purely on `CubeDef` + `CubeQuery`, producing the next valid
 * `CubeQuery` (or a refusal message). All stored keys stay unchanged: drilling
 * switches the active level key on the axis and records the parent member as a
 * filter + page filter so the reader always sees the active drill context and
 * can clear it in one click.
 *
 * PURE module: importable from client components, server code and scripts.
 */

import { CUBE_LIMITS, type CubeQuery } from "./query";
import { cubeDimension, levelsHead, type CubeDef } from "./schema";

export type DrillAxis = "rows" | "columns";
export type DrillResult = { ok: true; query: CubeQuery } | { ok: false; error: string };

/**
 * The ordered drillable levels of the hierarchy `dimKey` belongs to (coarsest
 * first), or `[]` when `dimKey` is not part of a drillable hierarchy.
 *
 * Note: "Wochentag" sits in the "Zeit" group's `levels` for the builder UI
 * (tested by `time:check`), but is a cyclic attribute rather than a sub-level
 * of "Tag", so it is excluded from drill-down / drill-up chains.
 */
export function drillLevels(cube: CubeDef, dimKey: string): { key: string; label: string }[] {
  const head = levelsHead(cube, dimKey);
  if (!head?.levels?.length) return [];
  const isTime = head.group === "Zeit" || head.kind === "time";
  const chain = isTime ? head.levels.filter((l) => l.key !== "Wochentag") : head.levels;
  return chain.some((l) => l.key === dimKey) ? chain : [];
}

/** The next finer level below `dimKey` in its hierarchy, if any. */
export function nextDrillLevel(cube: CubeDef, dimKey: string): { key: string; label: string } | undefined {
  const chain = drillLevels(cube, dimKey);
  const idx = chain.findIndex((l) => l.key === dimKey);
  return idx >= 0 && idx + 1 < chain.length ? chain[idx + 1] : undefined;
}

/** The next coarser level above `dimKey` in its hierarchy, if any. */
export function prevDrillLevel(cube: CubeDef, dimKey: string): { key: string; label: string } | undefined {
  const chain = drillLevels(cube, dimKey);
  const idx = chain.findIndex((l) => l.key === dimKey);
  return idx > 0 ? chain[idx - 1] : undefined;
}

function tidyQuery(q: CubeQuery): CubeQuery {
  const next: CubeQuery = { ...q };
  if (!next.sort) delete next.sort;
  if (!next.limit) delete next.limit;
  if (!next.pages?.length) delete next.pages;
  if (!next.showEmpty) delete next.showEmpty;
  if (!next.rowFilters?.length) delete next.rowFilters;
  if (!next.top) delete next.top;
  if (!next.calcs?.length) delete next.calcs;
  if (!next.calculated?.length) delete next.calculated;
  if (next.totalRow !== false) delete next.totalRow;
  if (!next.totalColumn) delete next.totalColumn;
  if (!next.calculatedMembers?.length) delete next.calculatedMembers;
  if (!next.memberLabels || Object.keys(next.memberLabels).length === 0) delete next.memberLabels;
  return next;
}

function clearColumnRefs(q: CubeQuery): CubeQuery {
  return {
    ...q,
    sort: q.sort && (q.sort.member !== undefined || q.sort.total) ? { by: q.sort.by, dir: q.sort.dir } : q.sort,
    rowFilters: q.rowFilters?.filter((f) => f.member === undefined),
    top: q.top && q.top.member !== undefined ? undefined : q.top,
  };
}

function upsertFilter(q: CubeQuery, dim: string, members: string[]): { ok: true; filters: CubeQuery["filters"] } | { ok: false; error: string } {
  const has = q.filters.some((f) => f.dim === dim);
  if (has) {
    let placed = false;
    const filters = q.filters.flatMap((f) => {
      if (f.dim !== dim) return [f];
      if (placed) return [];
      placed = true;
      return [{ dim, members }];
    });
    return { ok: true, filters };
  }
  if (q.filters.length >= CUBE_LIMITS.filters) {
    return { ok: false, error: `Maximal ${CUBE_LIMITS.filters} Filter gleichzeitig erlaubt.` };
  }
  return { ok: true, filters: [...q.filters, { dim, members }] };
}

function ensurePage(pages: string[] | undefined, dim: string): string[] {
  const list = pages ?? [];
  if (list.includes(dim) || list.length >= CUBE_LIMITS.pages) return list;
  return [...list, dim];
}

/**
 * Drill down from a concrete member of `dimKey` on `axis` into a finer level
 * (`targetLevel`, default: `nextDrillLevel`).
 *
 * Example: rows = ["Monat"], click "Nov 2026" → rows = ["Zeit"],
 * filters += { dim: "Monat", members: ["Nov 2026"] }, pages += "Monat".
 */
export function drillDown(
  cube: CubeDef,
  q: CubeQuery,
  axis: DrillAxis,
  dimKey: string,
  memberKey: string,
  targetLevel?: string,
): DrillResult {
  const chain = drillLevels(cube, dimKey);
  const curIdx = chain.findIndex((l) => l.key === dimKey);
  if (curIdx < 0) return { ok: false, error: "Diese Dimension hat keine tiefere Hierarchie-Ebene." };

  const target = targetLevel ? chain.find((l, i) => i > curIdx && l.key === targetLevel) : chain[curIdx + 1];
  if (!target) return { ok: false, error: "Es gibt keine tiefere Ebene in dieser Hierarchie." };

  const otherAxis: DrillAxis = axis === "rows" ? "columns" : "rows";
  if (q[otherAxis].includes(target.key)) {
    return { ok: false, error: `Die Ebene „${target.label}“ liegt bereits auf der anderen Achse.` };
  }
  if (!q[axis].includes(dimKey)) {
    return { ok: false, error: `Die Dimension „${dimKey}“ liegt nicht auf dieser Achse.` };
  }

  const nextFilters = upsertFilter(q, dimKey, [memberKey]);
  if (!nextFilters.ok) return nextFilters;

  // Replace `dimKey` with `target.key` on `axis` (avoid duplicate if target already sits on the same axis)
  const replaced = q[axis].includes(target.key)
    ? q[axis].filter((k) => k !== dimKey)
    : q[axis].map((k) => (k === dimKey ? target.key : k));

  let next: CubeQuery = {
    ...q,
    [axis]: replaced,
    filters: nextFilters.filters,
    pages: ensurePage(q.pages, dimKey),
  };
  if (axis === "columns") next = clearColumnRefs(next);
  return { ok: true, query: tidyQuery(next) };
}

/**
 * Drill up from `dimKey` on `axis` to a coarser level (`targetLevel`, default:
 * `prevDrillLevel`). Clears the drill-down filter on the target level and the
 * abandoned finer level so the coarser view shows all members again.
 */
export function drillUp(cube: CubeDef, q: CubeQuery, axis: DrillAxis, dimKey: string, targetLevel?: string): DrillResult {
  const chain = drillLevels(cube, dimKey);
  const curIdx = chain.findIndex((l) => l.key === dimKey);
  if (curIdx <= 0) return { ok: false, error: "Es gibt keine höhere Ebene in dieser Hierarchie." };

  const target = targetLevel ? chain.find((l, i) => i < curIdx && l.key === targetLevel) : chain[curIdx - 1];
  if (!target) return { ok: false, error: "Es gibt keine höhere Ebene in dieser Hierarchie." };

  const otherAxis: DrillAxis = axis === "rows" ? "columns" : "rows";
  if (q[otherAxis].includes(target.key)) {
    return { ok: false, error: `Die Ebene „${target.label}“ liegt bereits auf der anderen Achse.` };
  }
  if (!q[axis].includes(dimKey)) {
    return { ok: false, error: `Die Dimension „${dimKey}“ liegt nicht auf dieser Achse.` };
  }

  const replaced = q[axis].includes(target.key)
    ? q[axis].filter((k) => k !== dimKey)
    : q[axis].map((k) => (k === dimKey ? target.key : k));

  const nextPages = (q.pages ?? []).filter((p) => p !== target.key && p !== dimKey);
  const nextFilters = q.filters.filter((f) => f.dim !== target.key && f.dim !== dimKey);

  let next: CubeQuery = {
    ...q,
    [axis]: replaced,
    filters: nextFilters,
    pages: nextPages.length ? nextPages : undefined,
  };
  if (axis === "columns") next = clearColumnRefs(next);
  return { ok: true, query: tidyQuery(next) };
}

/**
 * Drill across from a concrete member of `dimKey` on `axis` into ANY other
 * dimension `targetDim` (on `targetAxis`, default: same axis).
 *
 * Fixes `dimKey = [memberKey]` as a page filter and shows `targetDim` on the
 * destination axis, replacing `dimKey` on its original axis.
 */
export function drillAcross(
  cube: CubeDef,
  q: CubeQuery,
  axis: DrillAxis,
  dimKey: string,
  memberKey: string,
  targetDim: string,
  targetAxis: DrillAxis = axis,
): DrillResult {
  if (targetDim === dimKey) return { ok: false, error: "Wähle eine andere Dimension für Drill-across." };
  const target = cubeDimension(cube, targetDim);
  if (!target) return { ok: false, error: `Unbekannte Dimension „[${targetDim}]“.` };
  if (!q[axis].includes(dimKey)) return { ok: false, error: `Die Dimension „${dimKey}“ liegt nicht auf dieser Achse.` };

  const nextFilters = upsertFilter(q, dimKey, [memberKey]);
  if (!nextFilters.ok) return nextFilters;

  let nextRows = [...q.rows];
  let nextCols = [...q.columns];

  if (targetAxis === axis) {
    if (axis === "rows") {
      nextCols = nextCols.filter((k) => k !== targetDim);
      nextRows = nextRows.includes(targetDim)
        ? nextRows.filter((k) => k !== dimKey)
        : nextRows.map((k) => (k === dimKey ? targetDim : k));
    } else {
      nextRows = nextRows.filter((k) => k !== targetDim);
      nextCols = [targetDim];
    }
  } else if (targetAxis === "columns") {
    // Move across from rows to columns: pin `dimKey` to page filters, put `targetDim` on columns
    nextRows = nextRows.filter((k) => k !== dimKey && k !== targetDim);
    nextCols = [targetDim];
  } else {
    // Move across from columns to rows
    nextCols = nextCols.filter((k) => k !== dimKey && k !== targetDim);
    if (!nextRows.includes(targetDim)) {
      if (nextRows.length >= CUBE_LIMITS.rows) {
        return { ok: false, error: `Maximal ${CUBE_LIMITS.rows} Zeilendimensionen erlaubt.` };
      }
      nextRows.push(targetDim);
    }
  }

  let next: CubeQuery = {
    ...q,
    rows: nextRows,
    columns: nextCols,
    filters: nextFilters.filters,
    pages: ensurePage(q.pages, dimKey),
  };
  if (q.columns[0] !== next.columns[0]) next = clearColumnRefs(next);
  if (next.columns.length === 0) next = { ...next, totalColumn: undefined };
  return { ok: true, query: tidyQuery(next) };
}
