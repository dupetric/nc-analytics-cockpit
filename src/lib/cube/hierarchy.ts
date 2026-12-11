/**
 * Hierarchy navigation for cube queries (v1 and v2):
 *   - v1 (`CubeQuery`): level-key replacement (`drillDown`, `drillUp`, `drillAcross`),
 *     unchanged for existing editor & `engine:check`.
 *   - v2 (`CubeQueryV2`): in-place expand/collapse (`toggleExpand`, `expandAll`,
 *     `collapseAll`), drill all selected members into a level (`drillIntoLevel`),
 *     `drillDown`, `drillUp` and `drillAcross` (preserving `Measures` on any axis).
 *
 * PURE module: importable from client components, server code and scripts.
 */

import {
  CUBE_LIMITS,
  isCubeQueryV2,
  RELATIVE_TIME_IDS,
  type AnyCubeQuery,
  type AxisEntry,
  type CubeQuery,
  type CubeQueryV2,
  type DimensionSpec,
  type MemberRef,
  type RelativeTimeId,
} from "./query";
import {
  ALL_MEMBER_KEY,
  CALCULATED_MEMBER_KEY,
  cubeDimension,
  hierarchyOf,
  levelsHead,
  logicalDimension,
  MEASURES_DIM,
  type CubeDef,
} from "./schema";

export type DrillAxis = "rows" | "columns";
export type DrillResult = { ok: true; query: CubeQuery } | { ok: false; error: string };
export type DrillResultV2 = { ok: true; query: CubeQueryV2 } | { ok: false; error: string };

const REL_ID_SET: ReadonlySet<string> = new Set(RELATIVE_TIME_IDS);

function isRelativeTimeId(id: string): id is RelativeTimeId {
  return REL_ID_SET.has(id);
}

// ── v1 hierarchy level inspection (unchanged) ────────────────────────────────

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

/** v2: Ordered levels (coarsest first) of a logical dimension's hierarchy. */
export function drillLevelsV2(
  cube: CubeDef,
  dimKey: string,
  hierarchyKey?: string,
): { key: string; label: string }[] {
  const ld = logicalDimension(cube, dimKey);
  if (!ld) return [];
  const hier = hierarchyOf(ld, hierarchyKey);
  if (!hier) return [];
  return hier.levels.map((l) => ({ key: l.key, label: l.label }));
}

// ── v1 helpers (unchanged) ───────────────────────────────────────────────────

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

function drillDownV1(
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

function drillUpV1(cube: CubeDef, q: CubeQuery, axis: DrillAxis, dimKey: string, targetLevel?: string): DrillResult {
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

function drillAcrossV1(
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
    nextRows = nextRows.filter((k) => k !== dimKey && k !== targetDim);
    nextCols = [targetDim];
  } else {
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

// ── v2 hierarchy operations ──────────────────────────────────────────────────

function clearColumnRefsV2(q: CubeQueryV2): CubeQueryV2 {
  const nextSort =
    q.sort && (q.sort.colCoord !== undefined || q.sort.total)
      ? { by: q.sort.by, dir: q.sort.dir }
      : q.sort;
  const nextRowFilters = q.rowFilters?.filter((f) => f.colCoord === undefined);
  const nextTop = q.top && q.top.colCoord !== undefined ? undefined : q.top;
  const next: CubeQueryV2 = { ...q };
  if (nextSort) next.sort = nextSort;
  else delete next.sort;
  if (nextRowFilters?.length) next.rowFilters = nextRowFilters;
  else delete next.rowFilters;
  if (nextTop) next.top = nextTop;
  else delete next.top;
  return next;
}

function updateDimSpecV2(q: CubeQueryV2, dimKey: string, spec: DimensionSpec): CubeQueryV2 {
  return {
    ...q,
    dimensions: {
      ...q.dimensions,
      [dimKey]: spec,
    },
  };
}

function preservedDimProps(spec: DimensionSpec): Partial<DimensionSpec> {
  return {
    ...(spec.hierarchy ? { hierarchy: spec.hierarchy } : {}),
    ...(spec.page ? { page: spec.page } : {}),
    ...(spec.timeFilter ? { timeFilter: spec.timeFilter } : {}),
    ...(spec.bookmarks?.length ? { bookmarks: spec.bookmarks } : {}),
  };
}

function memberKeyToRef(memberKey: string, level?: string): MemberRef {
  if (memberKey === ALL_MEMBER_KEY) return { t: "all" };
  if (memberKey.startsWith("rel:")) {
    const id = memberKey.slice(4);
    if (isRelativeTimeId(id)) return { t: "rel", id };
  }
  if (CALCULATED_MEMBER_KEY.test(memberKey)) return { t: "cm", k: memberKey };
  return { t: "m", k: memberKey, ...(level ? { l: level } : {}) };
}

function isExpandedChildPath(candidate: string, parentPath: string): boolean {
  if (parentPath === ALL_MEMBER_KEY) return true;
  return candidate === parentPath || candidate.startsWith(`${parentPath}/`);
}

/**
 * v2: Toggles in-place expand/collapse for one hierarchy node `path` on `dimKey`.
 * Collapsing a node also removes any expanded descendant paths beneath it.
 */
export function toggleExpand(
  cube: CubeDef,
  q: CubeQueryV2,
  dimKey: string,
  path: string,
): DrillResultV2 {
  const ld = logicalDimension(cube, dimKey);
  if (!ld) return { ok: false, error: `Unbekannte Dimension „[${dimKey}]“.` };
  const spec: DimensionSpec = q.dimensions[dimKey] ?? { mode: "all" };
  const current = spec.expanded ?? [];

  if (current.includes(path)) {
    const remaining = current.filter((p) => !isExpandedChildPath(p, path));
    const remainingHidden = (spec.hiddenParents ?? []).filter((p) => !isExpandedChildPath(p, path));
    const nextSpec: DimensionSpec = { ...spec };
    if (remaining.length > 0) nextSpec.expanded = remaining;
    else delete nextSpec.expanded;
    if (remainingHidden.length > 0) nextSpec.hiddenParents = remainingHidden;
    else delete nextSpec.hiddenParents;
    delete nextSpec.expandAll;
    return { ok: true, query: updateDimSpecV2(q, dimKey, nextSpec) };
  }

  if (spec.expandAll && path === ALL_MEMBER_KEY) {
    const nextSpec: DimensionSpec = { ...spec };
    delete nextSpec.expandAll;
    delete nextSpec.expanded;
    delete nextSpec.hiddenParents;
    return { ok: true, query: updateDimSpecV2(q, dimKey, nextSpec) };
  }

  if (current.length >= CUBE_LIMITS.v2.maxExpanded) {
    return { ok: false, error: `Maximal ${CUBE_LIMITS.v2.maxExpanded} aufgeklappte Elemente pro Dimension erlaubt.` };
  }
  const nextSpec: DimensionSpec = {
    ...spec,
    expanded: [...current, path],
  };
  return { ok: true, query: updateDimSpecV2(q, dimKey, nextSpec) };
}

/** v2: Expands all hierarchy levels of `dimKey` (`expandAll: true`). */
export function expandAll(cube: CubeDef, q: CubeQueryV2, dimKey: string): DrillResultV2 {
  const ld = logicalDimension(cube, dimKey);
  if (!ld) return { ok: false, error: `Unbekannte Dimension „[${dimKey}]“.` };
  const spec: DimensionSpec = q.dimensions[dimKey] ?? { mode: "all" };
  const nextSpec: DimensionSpec = { ...spec, expandAll: true };
  delete nextSpec.expanded;
  return { ok: true, query: updateDimSpecV2(q, dimKey, nextSpec) };
}

/** v2: Collapses all expanded paths and `drilledLevel` on `dimKey`. */
export function collapseAll(cube: CubeDef, q: CubeQueryV2, dimKey: string): DrillResultV2 {
  const ld = logicalDimension(cube, dimKey);
  if (!ld) return { ok: false, error: `Unbekannte Dimension „[${dimKey}]“.` };
  const spec: DimensionSpec = q.dimensions[dimKey] ?? { mode: "all" };
  const nextSpec: DimensionSpec = { ...spec };
  delete nextSpec.expandAll;
  delete nextSpec.expanded;
  delete nextSpec.hiddenParents;
  delete nextSpec.drilledLevel;
  return { ok: true, query: updateDimSpecV2(q, dimKey, nextSpec) };
}

/**
 * v2: "Drill all selected members into a level" (sets `dimensions[dimKey].drilledLevel`).
 */
export function drillIntoLevel(
  cube: CubeDef,
  q: CubeQueryV2,
  dimKey: string,
  targetLevel: string,
): DrillResultV2 {
  const ld = logicalDimension(cube, dimKey);
  if (!ld) return { ok: false, error: `Unbekannte Dimension „[${dimKey}]“.` };
  const onRows = q.rows.some((e) => e.dim === dimKey);
  const onCols = q.columns.some((e) => e.dim === dimKey);
  if (!onRows && !onCols) {
    return { ok: false, error: `Die Dimension „${ld.label}“ liegt auf keiner Achse.` };
  }
  const spec: DimensionSpec = q.dimensions[dimKey] ?? { mode: "all" };
  const hier = hierarchyOf(ld, spec.hierarchy);
  if (!hier || !hier.levels.some((l) => l.key === targetLevel)) {
    return { ok: false, error: `Unbekannte Ebene „${targetLevel}“ der Dimension „${ld.label}“.` };
  }
  const nextSpec: DimensionSpec = { ...spec };
  delete nextSpec.expanded;
  delete nextSpec.expandAll;
  delete nextSpec.hiddenParents;
  if (spec.mode === "level" && spec.level === targetLevel) {
    delete nextSpec.drilledLevel;
  } else {
    nextSpec.drilledLevel = targetLevel;
  }
  const updated = updateDimSpecV2(q, dimKey, nextSpec);
  return { ok: true, query: onCols ? clearColumnRefsV2(updated) : updated };
}

function drillDownV2(
  cube: CubeDef,
  q: CubeQueryV2,
  axis: DrillAxis,
  dimKey: string,
  memberKey: string,
  targetLevel?: string,
): DrillResultV2 {
  if (!q[axis].some((e) => e.dim === dimKey)) {
    return { ok: false, error: `Die Dimension „${dimKey}“ liegt nicht auf dieser Achse.` };
  }
  const ld = logicalDimension(cube, dimKey);
  if (!ld) return { ok: false, error: `Unbekannte Dimension „[${dimKey}]“.` };
  const spec: DimensionSpec = q.dimensions[dimKey] ?? { mode: "all" };
  const hier = hierarchyOf(ld, spec.hierarchy);
  if (!hier || hier.levels.length === 0) {
    return { ok: false, error: "Diese Dimension hat keine tiefere Hierarchie-Ebene." };
  }

  // Without explicit `targetLevel`, a hierarchy path triggers in-place expand
  if (!targetLevel && (memberKey === ALL_MEMBER_KEY || memberKey.includes(":"))) {
    const current = spec.expanded ?? [];
    if (current.includes(memberKey)) return { ok: true, query: q };
    return toggleExpand(cube, q, dimKey, memberKey);
  }

  const levels = hier.levels;
  let curIdx = -1;
  let memberLevel: string | undefined;
  if (memberKey !== ALL_MEMBER_KEY) {
    if (spec.drilledLevel) {
      curIdx = levels.findIndex((l) => l.key === spec.drilledLevel);
      memberLevel = spec.drilledLevel;
    } else if (spec.mode === "level") {
      const lvl = spec.level ?? levels[0]?.key;
      curIdx = levels.findIndex((l) => l.key === lvl);
      memberLevel = lvl;
    } else if (memberKey.includes(":")) {
      const seg = memberKey.split("/").pop() ?? memberKey;
      const lvl = seg.split(":")[0];
      curIdx = levels.findIndex((l) => l.key === lvl);
      memberLevel = lvl;
    }
  }

  const target = targetLevel
    ? levels.find((l, i) => i > curIdx && l.key === targetLevel)
    : levels[curIdx + 1];
  if (!target) return { ok: false, error: "Es gibt keine tiefere Ebene in dieser Hierarchie." };

  const preserved = preservedDimProps(spec);
  let nextSpec: DimensionSpec;
  if (memberKey === ALL_MEMBER_KEY) {
    nextSpec = { ...preserved, mode: "level", level: target.key };
  } else {
    const rawKey = memberKey.includes(":") ? (memberKey.split("/").pop()?.split(":").slice(1).join(":") ?? memberKey) : memberKey;
    nextSpec = {
      ...preserved,
      mode: "members",
      members: [memberKeyToRef(rawKey, memberLevel)],
      drilledLevel: target.key,
    };
  }
  const updated = updateDimSpecV2(q, dimKey, nextSpec);
  return { ok: true, query: axis === "columns" ? clearColumnRefsV2(updated) : updated };
}

function drillUpV2(
  cube: CubeDef,
  q: CubeQueryV2,
  axis: DrillAxis,
  dimKey: string,
  targetLevel?: string,
): DrillResultV2 {
  if (!q[axis].some((e) => e.dim === dimKey)) {
    return { ok: false, error: `Die Dimension „${dimKey}“ liegt nicht auf dieser Achse.` };
  }
  const ld = logicalDimension(cube, dimKey);
  if (!ld) return { ok: false, error: `Unbekannte Dimension „[${dimKey}]“.` };
  const spec: DimensionSpec = q.dimensions[dimKey] ?? { mode: "all" };
  const hier = hierarchyOf(ld, spec.hierarchy);
  if (!hier || hier.levels.length === 0) {
    return { ok: false, error: "Es gibt keine höhere Ebene in dieser Hierarchie." };
  }

  const levels = hier.levels;
  const preserved = preservedDimProps(spec);
  let nextSpec: DimensionSpec;

  if (spec.drilledLevel) {
    const curIdx = levels.findIndex((l) => l.key === spec.drilledLevel);
    const target = targetLevel
      ? levels.find((l, i) => i < curIdx && l.key === targetLevel)
      : curIdx > 0
        ? levels[curIdx - 1]
        : undefined;
    if (targetLevel && !target) return { ok: false, error: "Es gibt keine höhere Ebene in dieser Hierarchie." };
    nextSpec = target ? { ...preserved, mode: "level", level: target.key } : { ...preserved, mode: "all" };
  } else if (spec.expandAll || (spec.expanded && spec.expanded.length > 0)) {
    if (targetLevel) {
      if (!levels.some((l) => l.key === targetLevel)) {
        return { ok: false, error: "Es gibt keine höhere Ebene in dieser Hierarchie." };
      }
      nextSpec = { ...preserved, mode: "level", level: targetLevel };
    } else if (spec.mode === "level" && spec.level) {
      nextSpec = { ...preserved, mode: "level", level: spec.level };
    } else {
      nextSpec = { ...preserved, mode: "all" };
    }
  } else if (spec.mode === "level") {
    const curLvl = spec.level ?? levels[0]?.key;
    const curIdx = levels.findIndex((l) => l.key === curLvl);
    if (targetLevel) {
      const target = levels.find((l, i) => i < curIdx && l.key === targetLevel);
      if (!target) return { ok: false, error: "Es gibt keine höhere Ebene in dieser Hierarchie." };
      nextSpec = { ...preserved, mode: "level", level: target.key };
    } else if (curIdx > 0) {
      const prev = levels[curIdx - 1];
      nextSpec = prev ? { ...preserved, mode: "level", level: prev.key } : { ...preserved, mode: "all" };
    } else {
      nextSpec = { ...preserved, mode: "all" };
    }
  } else if (spec.mode === "members") {
    if (targetLevel) {
      if (!levels.some((l) => l.key === targetLevel)) {
        return { ok: false, error: "Es gibt keine höhere Ebene in dieser Hierarchie." };
      }
      nextSpec = { ...preserved, mode: "level", level: targetLevel };
    } else {
      nextSpec = { ...preserved, mode: "all" };
    }
  } else {
    return { ok: false, error: "Es gibt keine höhere Ebene in dieser Hierarchie." };
  }

  const updated = updateDimSpecV2(q, dimKey, nextSpec);
  return { ok: true, query: axis === "columns" ? clearColumnRefsV2(updated) : updated };
}

function drillAcrossV2(
  cube: CubeDef,
  q: CubeQueryV2,
  axis: DrillAxis,
  dimKey: string,
  memberKey: string,
  targetDim: string,
  targetAxis: DrillAxis = axis,
): DrillResultV2 {
  if (targetDim === dimKey) return { ok: false, error: "Wähle eine andere Dimension für Drill-across." };
  if (dimKey === MEASURES_DIM || targetDim === MEASURES_DIM) {
    return { ok: false, error: "Drill-across ist nur zwischen Dimensionen möglich." };
  }
  const sourceLd = logicalDimension(cube, dimKey);
  const targetLd = logicalDimension(cube, targetDim);
  if (!sourceLd) return { ok: false, error: `Unbekannte Dimension „[${dimKey}]“.` };
  if (!targetLd) return { ok: false, error: `Unbekannte Dimension „[${targetDim}]“.` };
  if (!q[axis].some((e) => e.dim === dimKey)) {
    return { ok: false, error: `Die Dimension „${sourceLd.label}“ liegt nicht auf dieser Achse.` };
  }

  const nextPages = [...(q.pages ?? [])];
  if (!nextPages.includes(dimKey)) {
    if (nextPages.length >= CUBE_LIMITS.v2.pages) {
      return { ok: false, error: `Maximal ${CUBE_LIMITS.v2.pages} Seitenfilter gleichzeitig erlaubt.` };
    }
    nextPages.push(dimKey);
  }

  let nextRows: AxisEntry[] = [...q.rows];
  let nextCols: AxisEntry[] = [...q.columns];

  if (targetAxis === axis) {
    if (axis === "rows") {
      nextCols = nextCols.filter((e) => e.dim !== targetDim);
      nextRows = nextRows.some((e) => e.dim === targetDim)
        ? nextRows.filter((e) => e.dim !== dimKey)
        : nextRows.map((e) => (e.dim === dimKey ? { dim: targetDim } : e));
    } else {
      nextRows = nextRows.filter((e) => e.dim !== targetDim);
      nextCols = nextCols.some((e) => e.dim === targetDim)
        ? nextCols.filter((e) => e.dim !== dimKey)
        : nextCols.map((e) => (e.dim === dimKey ? { dim: targetDim } : e));
    }
  } else if (targetAxis === "columns") {
    nextRows = nextRows.filter((e) => e.dim !== dimKey && e.dim !== targetDim);
    if (!nextCols.some((e) => e.dim === targetDim)) {
      if (nextCols.length >= CUBE_LIMITS.v2.axisDims) {
        return { ok: false, error: `Maximal ${CUBE_LIMITS.v2.axisDims} Dimensionen pro Achse erlaubt.` };
      }
      // Insert before `Measures` when `Measures` is last on columns, else append
      const mIdx = nextCols.findIndex((e) => e.dim === MEASURES_DIM);
      if (mIdx >= 0 && mIdx === nextCols.length - 1) {
        nextCols = [...nextCols.slice(0, mIdx), { dim: targetDim }, nextCols[mIdx]];
      } else {
        nextCols.push({ dim: targetDim });
      }
    }
  } else {
    nextCols = nextCols.filter((e) => e.dim !== dimKey && e.dim !== targetDim);
    if (!nextRows.some((e) => e.dim === targetDim)) {
      if (nextRows.length >= CUBE_LIMITS.v2.axisDims) {
        return { ok: false, error: `Maximal ${CUBE_LIMITS.v2.axisDims} Dimensionen pro Achse erlaubt.` };
      }
      nextRows.push({ dim: targetDim });
    }
  }

  const placed = new Set<string>([
    ...nextRows.map((e) => e.dim),
    ...nextCols.map((e) => e.dim),
    ...nextPages,
  ]);
  if (placed.size > CUBE_LIMITS.v2.totalPlacedDims) {
    return { ok: false, error: `Maximal ${CUBE_LIMITS.v2.totalPlacedDims} platzierte Dimensionen gleichzeitig erlaubt.` };
  }

  const srcSpec: DimensionSpec = q.dimensions[dimKey] ?? { mode: "all" };
  const srcHier = hierarchyOf(sourceLd, srcSpec.hierarchy);
  const srcLevel = srcSpec.drilledLevel ?? srcSpec.level ?? (srcHier?.levels.length === 1 ? srcHier.levels[0]?.key : undefined);
  const nextSrcSpec: DimensionSpec = {
    ...srcSpec,
    page: { members: [memberKeyToRef(memberKey, srcLevel)] },
  };

  const tgtSpec: DimensionSpec =
    q.dimensions[targetDim] ??
    (targetLd.hierarchies[0]?.levels.length === 1
      ? { mode: "level", level: targetLd.hierarchies[0].levels[0]?.key }
      : { mode: "all" });

  let next: CubeQueryV2 = {
    ...q,
    rows: nextRows,
    columns: nextCols,
    pages: nextPages,
    dimensions: {
      ...q.dimensions,
      [dimKey]: nextSrcSpec,
      [targetDim]: tgtSpec,
    },
  };

  const colsChanged =
    q.columns.length !== nextCols.length ||
    q.columns.some((e, i) => e.dim !== nextCols[i]?.dim);
  if (colsChanged) next = clearColumnRefsV2(next);
  return { ok: true, query: next };
}

// ── Public overloaded entry points (v1 + v2) ─────────────────────────────────

/**
 * Drill down from a concrete member of `dimKey` on `axis` into a finer level
 * (`targetLevel`, default: next finer level; in v2 without `targetLevel`, a
 * hierarchy path expands in-place).
 */
export function drillDown(
  cube: CubeDef,
  q: CubeQuery,
  axis: DrillAxis,
  dimKey: string,
  memberKey: string,
  targetLevel?: string,
): DrillResult;
export function drillDown(
  cube: CubeDef,
  q: CubeQueryV2,
  axis: DrillAxis,
  dimKey: string,
  memberKey: string,
  targetLevel?: string,
): DrillResultV2;
export function drillDown(
  cube: CubeDef,
  q: AnyCubeQuery,
  axis: DrillAxis,
  dimKey: string,
  memberKey: string,
  targetLevel?: string,
): DrillResult | DrillResultV2 {
  if (isCubeQueryV2(q)) return drillDownV2(cube, q, axis, dimKey, memberKey, targetLevel);
  return drillDownV1(cube, q, axis, dimKey, memberKey, targetLevel);
}

/**
 * Drill up from `dimKey` on `axis` to a coarser level (`targetLevel`, default:
 * next coarser level; in v2 stepping up from the coarsest level returns to `All`).
 */
export function drillUp(cube: CubeDef, q: CubeQuery, axis: DrillAxis, dimKey: string, targetLevel?: string): DrillResult;
export function drillUp(cube: CubeDef, q: CubeQueryV2, axis: DrillAxis, dimKey: string, targetLevel?: string): DrillResultV2;
export function drillUp(
  cube: CubeDef,
  q: AnyCubeQuery,
  axis: DrillAxis,
  dimKey: string,
  targetLevel?: string,
): DrillResult | DrillResultV2 {
  if (isCubeQueryV2(q)) return drillUpV2(cube, q, axis, dimKey, targetLevel);
  return drillUpV1(cube, q, axis, dimKey, targetLevel);
}

/**
 * Drill across from a concrete member of `dimKey` on `axis` into ANY other
 * dimension `targetDim` (on `targetAxis`, default: same axis), pinning `dimKey`
 * to page filters and preserving `Measures` in v2.
 */
export function drillAcross(
  cube: CubeDef,
  q: CubeQuery,
  axis: DrillAxis,
  dimKey: string,
  memberKey: string,
  targetDim: string,
  targetAxis?: DrillAxis,
): DrillResult;
export function drillAcross(
  cube: CubeDef,
  q: CubeQueryV2,
  axis: DrillAxis,
  dimKey: string,
  memberKey: string,
  targetDim: string,
  targetAxis?: DrillAxis,
): DrillResultV2;
export function drillAcross(
  cube: CubeDef,
  q: AnyCubeQuery,
  axis: DrillAxis,
  dimKey: string,
  memberKey: string,
  targetDim: string,
  targetAxis: DrillAxis = axis,
): DrillResult | DrillResultV2 {
  if (isCubeQueryV2(q)) return drillAcrossV2(cube, q, axis, dimKey, memberKey, targetDim, targetAxis);
  return drillAcrossV1(cube, q, axis, dimKey, memberKey, targetDim, targetAxis);
}
