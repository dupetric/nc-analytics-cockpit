/**
 * Report editor v2: the pure model (no React, no DOM).
 *
 * Every interaction – placing a dimension into Page filters / Rows / Columns,
 * moving or reordering cards, moving Measures (never removing it), switching
 * hierarchies, selecting levels or individual chips, expanding/collapsing,
 * filtering time, managing bookmarks or editing page filters – is a pure
 * function from `CubeQueryV2` to `CubeQueryV2 | Refusal`.
 *
 * All `CUBE_LIMITS.v2` bounds are enforced directly here before any state
 * changes, returning a structured `Refusal` (`code` + `params` + fallback text)
 * that the UI translates to German or English via `messages/*.json`.
 *
 * Stored v1 reports are upgraded on open via `upgradeQuery`, while untouched
 * reports are never rewritten (`loadReportFromMdx` + `serializeIfChanged`).
 */

import { getCube } from "@/lib/cube/cubes";
import type { HierNode } from "@/lib/cube/definition";
import { toggleExpand } from "@/lib/cube/hierarchy";
import {
  ALL_MEMBER_KEY,
  CUBE_LIMITS,
  isCubeQueryV2,
  MEASURES_DIM,
  NONE_MEMBER_KEY,
  querySpec,
  TIME_DIM_KEY,
  type AnyCubeQuery,
  type AxisEntry,
  type CubeQueryV2,
  type DimensionSpec,
  type MemberRef,
} from "@/lib/cube/query";
import {
  hierarchyOf,
  logicalDimension,
  NONE_MEMBER_LABEL,
  type CubeDef,
  type CubeLogicalDimension,
} from "@/lib/cube/schema";
import {
  parseIsoDay,
  RELATIVE_TIME_PRESETS,
  type RelativeTimeId,
  type TimeFilter,
} from "@/lib/cube/time";
import { upgradeQuery } from "@/lib/cube/upgrade";
import {
  analysisFromMdx,
  analysisToMdx,
  type AnalysisV2,
  type AnyAnalysis,
} from "@/lib/report/editor/builder/spec";

/** The three zones a card can sit in. "list" is the top strip of unused dimensions. */
export type Zone = "pages" | "rows" | "columns";
export type Place = Zone | "list";

export type Member = { key: string; label: string };
/** Members per legacy/level key, as `/api/cubes/{id}/members` returns them. */
export type Members = Record<string, Member[]>;
/** A node of a dimension hierarchy: a branch (with children) or a real member (a leaf). */
export type { HierNode };
/** Legacy time hierarchies per level key, as `/api/cubes/{id}/members` returns them. */
export type Hierarchies = Record<string, HierNode[]>;

/** A report folder as the editor needs it for "Move to". */
export type EditorFolder = { id: string; cube: string; name: string };

/** Structured refusal reason codes translated in `messages/de.json` and `messages/en.json`. */
export const ALL_REFUSAL_CODES = [
  "maxAxisDims",
  "maxPages",
  "maxPlacedDims",
  "maxMeasures",
  "minOneMeasure",
  "measuresNotRemovable",
  "maxMembers",
  "maxBookmarks",
  "maxExpanded",
  "maxCalcs",
  "maxRowFilters",
  "maxCalculated",
  "maxCalculatedMembers",
  "maxCellFormats",
  "maxFormatRules",
  "lastMember",
  "unknownDimension",
  "unknownHierarchy",
  "unknownLevel",
  "timeOnly",
  "invalidTimeFilter",
  "invalidFormula",
  "stillInUse",
  "noCube",
  "engineError",
] as const;
export type RefusalCode = (typeof ALL_REFUSAL_CODES)[number];

/** A change that was not made, with a structured reason code and fallback message. */
export type Refusal = {
  refused: string;
  code?: RefusalCode;
  params?: Record<string, string | number>;
};

export function refuse(code: RefusalCode, refused: string, params?: Record<string, string | number>): Refusal {
  return params ? { refused, code, params } : { refused, code };
}

export function isRefusal(v: unknown): v is Refusal {
  return typeof v === "object" && v !== null && "refused" in v;
}

export const MAX_AXIS_DIMS = CUBE_LIMITS.v2.axisDims;
export const MAX_PLACED_DIMS = CUBE_LIMITS.v2.totalPlacedDims;
export const MAX_PAGES = CUBE_LIMITS.v2.pages;
export const MAX_MEMBERS = CUBE_LIMITS.filterMembers;
export const MAX_BOOKMARKS = CUBE_LIMITS.v2.maxBookmarks;
export const MAX_EXPANDED = CUBE_LIMITS.v2.maxExpanded;

export const EMPTY_V2_QUERY: CubeQueryV2 = {
  v: 2,
  measures: [],
  rows: [],
  columns: [{ dim: MEASURES_DIM }],
  dimensions: {},
};

export const EMPTY: AnalysisV2 = { cube: "", chart: "table", query: EMPTY_V2_QUERY };

/** Ready-made v2 starting points, shown while a fresh report has no cube yet. */
export const TEMPLATES: { title: string; text: string; analysis: AnalysisV2 }[] = [
  {
    title: "Incoming and closed per week",
    text: "Is more coming in than gets closed?",
    analysis: {
      cube: "eingang",
      chart: "line",
      query: {
        v: 2,
        measures: ["eingang", "geschlossen"],
        rows: [{ dim: TIME_DIM_KEY }],
        columns: [{ dim: MEASURES_DIM }],
        dimensions: { [TIME_DIM_KEY]: { hierarchy: "weekly", mode: "level", level: "IsoWoche" } },
      },
    },
  },
  {
    title: "Ticket backlog by queue and age",
    text: "Where are the old tickets?",
    analysis: {
      cube: "tickets",
      chart: "stacked",
      query: {
        v: 2,
        measures: ["offene"],
        rows: [{ dim: "Queue" }],
        columns: [{ dim: "Alter" }, { dim: MEASURES_DIM }],
        dimensions: {
          Queue: { mode: "level", level: "Queue" },
          Alter: { mode: "level", level: "Alter" },
        },
      },
    },
  },
  {
    title: "Reopen rate by queue",
    text: "Which queue reopens the most?",
    analysis: {
      cube: "eingang",
      chart: "hbar",
      query: {
        v: 2,
        measures: ["reopenquote"],
        rows: [{ dim: "Queue" }],
        columns: [{ dim: MEASURES_DIM }],
        dimensions: { Queue: { mode: "level", level: "Queue" } },
        sort: { by: "reopenquote", dir: "desc" },
      },
    },
  },
];

/** A new report starts with the starter text of the source editor or with nothing. */
export function isStarter(mdx: string): boolean {
  const body = mdx.trim();
  return body === "" || (body.startsWith('<KpiBand horizon="day" />') && body.includes("Baustein einfügen"));
}

/** Nothing chosen yet: switching the cube loses nothing. */
export function isEmptyAnalysis(a: AnalysisV2): boolean {
  const q = a.query;
  const nonMeasureCols = q.columns.filter((c) => c.dim !== MEASURES_DIM);
  return (
    q.measures.length === 0 &&
    q.rows.length === 0 &&
    nonMeasureCols.length === 0 &&
    !(q.pages?.length) &&
    !(q.calculated?.length) &&
    !(q.calculatedMembers?.length)
  );
}

/** Two editor states are identical when they serialize to the exact same spec & options. */
export function sameAnalysis(a: AnalysisV2 | null, b: AnalysisV2 | null): boolean {
  if (a === null || b === null) return a === b;
  const text = (x: AnalysisV2) =>
    JSON.stringify([
      x.cube,
      x.chart,
      x.title ?? "",
      x.description ?? "",
      x.labels ? 1 : 0,
      x.axis ?? null,
      x.series ?? null,
      querySpec(x.query),
    ]);
  return a === b || text(a) === text(b);
}

// ── Reference & spec helpers ─────────────────────────────────────────────────

export function sameMemberRef(a: MemberRef, b: MemberRef): boolean {
  if (a.t !== b.t) return false;
  switch (a.t) {
    case "all":
      return true;
    case "m":
      return b.t === "m" && a.k === b.k && (a.l ?? "") === (b.l ?? "");
    case "cm":
      return b.t === "cm" && a.k === b.k;
    case "rel":
      return b.t === "rel" && a.id === b.id;
  }
}

export function dedupRefs(refs: readonly MemberRef[]): MemberRef[] {
  const out: MemberRef[] = [];
  for (const r of refs) {
    if (!out.some((x) => sameMemberRef(x, r))) out.push(r);
  }
  return out;
}

function cleanDimensionSpec(spec: DimensionSpec, ld?: CubeLogicalDimension): DimensionSpec {
  const next: DimensionSpec = { mode: spec.mode ?? "all" };
  const defHier = ld?.defaultHierarchy ?? "default";
  if (spec.hierarchy && spec.hierarchy !== defHier) next.hierarchy = spec.hierarchy;
  if (next.mode === "level" && spec.level) next.level = spec.level;
  if (next.mode === "members") {
    if (spec.level) next.level = spec.level;
    const members = dedupRefs(spec.members ?? []);
    if (members.length === 0 || (members.length === 1 && members[0]?.t === "all")) {
      next.mode = "all";
      delete next.level;
    } else {
      next.members = members;
    }
  }
  if (spec.drilledLevel) next.drilledLevel = spec.drilledLevel;
  if (spec.expandAll) next.expandAll = true;
  else if (spec.expanded?.length) next.expanded = [...new Set(spec.expanded)];
  if (spec.hiddenParents?.length) next.hiddenParents = [...new Set(spec.hiddenParents)];
  if (spec.bookmarks?.length) next.bookmarks = dedupRefs(spec.bookmarks);
  if (spec.page?.members) {
    const cleanedPage = dedupRefs(spec.page.members.filter((r) => r.t !== "all"));
    if (cleanedPage.length > 0) next.page = { members: cleanedPage };
  }
  if (spec.timeFilter && (spec.timeFilter.from || spec.timeFilter.to)) {
    next.timeFilter = {
      ...(spec.timeFilter.from ? { from: spec.timeFilter.from } : {}),
      ...(spec.timeFilter.to ? { to: spec.timeFilter.to } : {}),
    };
  }
  return next;
}

function isTrivialSpec(spec: DimensionSpec): boolean {
  return (
    spec.mode === "all" &&
    spec.hierarchy === undefined &&
    spec.level === undefined &&
    spec.members === undefined &&
    spec.drilledLevel === undefined &&
    spec.expanded === undefined &&
    spec.hiddenParents === undefined &&
    spec.expandAll === undefined &&
    spec.bookmarks === undefined &&
    spec.page === undefined &&
    spec.timeFilter === undefined
  );
}

/**
 * Strips default/empty optional keys and drops `dimensions[dim]` entries for
 * dimensions no longer placed in any zone, so stored v2 JSON stays lean and
 * canonical across round-trips.
 */
export function tidy(q: CubeQueryV2, cube?: CubeDef): CubeQueryV2 {
  const used = new Set<string>([
    ...q.rows.map((r) => r.dim),
    ...q.columns.map((c) => c.dim),
    ...(q.pages ?? []),
  ]);

  const dimensions: Record<string, DimensionSpec> = {};
  for (const [dimKey, rawSpec] of Object.entries(q.dimensions ?? {})) {
    if (!used.has(dimKey)) continue;
    const ld = cube && dimKey !== MEASURES_DIM ? logicalDimension(cube, dimKey) : undefined;
    const cleaned = cleanDimensionSpec(rawSpec, ld);
    if (dimKey === MEASURES_DIM && !cleaned.page) continue;
    if (!isTrivialSpec(cleaned)) {
      dimensions[dimKey] = cleaned;
    }
  }

  const next: CubeQueryV2 = {
    v: 2,
    measures: [...q.measures],
    rows: q.rows.map((e) => (e.fixedLevel ? { dim: e.dim, fixedLevel: e.fixedLevel } : { dim: e.dim })),
    columns: q.columns.map((e) => (e.fixedLevel ? { dim: e.dim, fixedLevel: e.fixedLevel } : { dim: e.dim })),
    dimensions,
  };

  if (q.pages?.length) next.pages = [...new Set(q.pages)];

  if (q.nonEmpty) {
    const ne: NonNullable<CubeQueryV2["nonEmpty"]> = {};
    if (q.nonEmpty.rows === false) ne.rows = false;
    if (q.nonEmpty.pages === true) ne.pages = true;
    if (ne.rows !== undefined || ne.pages !== undefined) next.nonEmpty = ne;
  }

  if (q.hideEmpty) {
    const he: NonNullable<CubeQueryV2["hideEmpty"]> = {};
    if (q.hideEmpty.rows === true) he.rows = true;
    if (q.hideEmpty.columns === true) he.columns = true;
    if (he.rows !== undefined || he.columns !== undefined) next.hideEmpty = he;
  }

  if (q.totals) {
    const tot: NonNullable<CubeQueryV2["totals"]> = {};
    if (q.totals.rows === false) tot.rows = false;
    if (q.totals.columns === true) tot.columns = true;
    if (tot.rows !== undefined || tot.columns !== undefined) next.totals = tot;
  }

  if (q.rowFilters?.length) next.rowFilters = q.rowFilters;
  if (q.top) next.top = q.top;
  if (q.sort) next.sort = q.sort;
  if (q.limit !== undefined) next.limit = q.limit;
  if (q.calcs?.length) next.calcs = q.calcs;
  if (q.calculated?.length) next.calculated = q.calculated;
  if (q.calculatedMembers?.length) next.calculatedMembers = q.calculatedMembers;
  if (q.cellFormats?.length) next.cellFormats = q.cellFormats;
  if (q.memberLabels) {
    const cleaned: Record<string, Record<string, string>> = {};
    for (const [d, map] of Object.entries(q.memberLabels)) {
      const entries = Object.entries(map).filter(([, v]) => v.trim() !== "");
      if (entries.length) cleaned[d] = Object.fromEntries(entries);
    }
    if (Object.keys(cleaned).length) next.memberLabels = cleaned;
  }
  return next;
}

// ── Opening v1/v2 reports without rewriting untouched reports ────────────────

function dedupAxisEntries(entries: readonly AxisEntry[]): AxisEntry[] {
  const out: AxisEntry[] = [];
  const seen = new Set<string>();
  for (const e of entries) {
    if (seen.has(e.dim)) continue;
    seen.add(e.dim);
    out.push({ dim: e.dim });
  }
  return out;
}

/**
 * Upgrades any v1 or v2 query into a clean native v2 editor query (stripping
 * `compat: "v1"` and legacy `fixedLevel`, ensuring `Measures` sits in one zone).
 */
export function openQuery(cube: CubeDef, q: AnyCubeQuery): CubeQueryV2 {
  const upgraded = isCubeQueryV2(q) ? q : upgradeQuery(cube, q);
  const rows = dedupAxisEntries(upgraded.rows);
  const cols = dedupAxisEntries(upgraded.columns);
  const pages = [...new Set(upgraded.pages ?? [])];

  // Guarantee Measures is placed in exactly one zone (default: end of columns)
  const hasMeasures =
    rows.some((e) => e.dim === MEASURES_DIM) ||
    cols.some((e) => e.dim === MEASURES_DIM) ||
    pages.includes(MEASURES_DIM);
  if (!hasMeasures) cols.push({ dim: MEASURES_DIM });

  const native: CubeQueryV2 = {
    ...upgraded,
    v: 2,
    rows,
    columns: cols,
    ...(pages.length ? { pages } : {}),
  };
  delete native.compat;
  return tidy(native, cube);
}

/** Upgrades a parsed v1 or v2 analysis into a native v2 editor analysis. */
export function openAnalysis(a: AnyAnalysis, cube?: CubeDef): AnalysisV2 {
  const resolved = cube ?? getCube(a.cube);
  if (resolved) {
    return { ...a, query: openQuery(resolved, a.query) };
  }
  if (isCubeQueryV2(a.query)) {
    return { ...a, query: tidy(a.query) };
  }
  return { ...a, query: { ...EMPTY_V2_QUERY, measures: [...a.query.measures] } };
}

/** Snapshot captured when a report is opened from MDX so untouched v1 reports are never rewritten. */
export interface LoadedReportState {
  originalMdx: string;
  analysis: AnalysisV2 | null;
}

/** Parses a stored report's MDX into the v2 editor state while preserving `originalMdx`. */
export function loadReportFromMdx(
  mdx: string,
  cubes?: readonly CubeDef[],
  initialCube?: string,
): LoadedReportState {
  const parsed = analysisFromMdx(mdx);
  if (parsed) {
    const cube = cubes?.find((c) => c.id === parsed.cube) ?? getCube(parsed.cube);
    return { originalMdx: mdx, analysis: openAnalysis(parsed, cube) };
  }
  if (!isStarter(mdx)) {
    return { originalMdx: mdx, analysis: null };
  }
  if (initialCube && (!cubes || cubes.some((c) => c.id === initialCube))) {
    return { originalMdx: mdx, analysis: { ...EMPTY, cube: initialCube } };
  }
  return { originalMdx: mdx, analysis: EMPTY };
}

/**
 * Returns the MDX to persist for the current editor state:
 * - if unchanged from `loaded.analysis`, returns `loaded.originalMdx` verbatim
 *   so an opened-but-unedited v1 report is NEVER rewritten;
 * - otherwise serializes `current` as Query v2 (`v: 2`).
 */
export function serializeIfChanged(current: AnalysisV2 | null, loaded: LoadedReportState): string | null {
  if (!current) return null;
  if (sameAnalysis(current, loaded.analysis)) return loaded.originalMdx;
  return analysisToMdx(current);
}

// ── Inspection helpers ───────────────────────────────────────────────────────

export function axisDims(q: CubeQueryV2, zone: Zone): string[] {
  if (zone === "pages") return [...(q.pages ?? [])];
  return q[zone].map((e) => e.dim);
}

export function measuresZone(q: CubeQueryV2): Zone {
  if (q.rows.some((e) => e.dim === MEASURES_DIM)) return "rows";
  if ((q.pages ?? []).includes(MEASURES_DIM)) return "pages";
  return "columns";
}

export function placedDimensions(q: CubeQueryV2): Set<string> {
  return new Set<string>([
    ...q.rows.map((e) => e.dim),
    ...q.columns.map((e) => e.dim),
    ...(q.pages ?? []),
  ]);
}

export function dimSpec(q: CubeQueryV2, dim: string): DimensionSpec {
  return q.dimensions[dim] ?? { mode: "all" };
}

export function pageSelection(q: CubeQueryV2, dim: string): MemberRef[] {
  return q.dimensions[dim]?.page?.members ?? [];
}

function defaultSpecForAxis(cube: CubeDef | undefined, dim: string, existing?: DimensionSpec): DimensionSpec {
  if (existing && existing.mode !== "all") return existing;
  if (cube && dim !== MEASURES_DIM) {
    const ld = logicalDimension(cube, dim);
    const hier = ld ? hierarchyOf(ld, existing?.hierarchy) : undefined;
    if (hier && hier.levels.length === 1 && hier.levels[0]) {
      return { ...(existing ?? { mode: "all" }), mode: "level", level: hier.levels[0].key };
    }
  }
  return existing ?? { mode: "all" };
}

function nonMeasureColDims(q: CubeQueryV2): string[] {
  return q.columns.filter((c) => c.dim !== MEASURES_DIM).map((c) => c.dim);
}

function clearColumnRefs(q: CubeQueryV2): CubeQueryV2 {
  const nextSort =
    q.sort && (q.sort.colCoord !== undefined || q.sort.total)
      ? { by: q.sort.by, dir: q.sort.dir }
      : q.sort;
  const nextRowFilters = q.rowFilters?.filter((f) => f.colCoord === undefined);
  const nextTop = q.top && q.top.colCoord !== undefined ? undefined : q.top;
  const nextCellFormats = q.cellFormats?.filter((cf) => cf.colCoord === undefined);
  const next: CubeQueryV2 = { ...q };
  if (nextSort) next.sort = nextSort;
  else delete next.sort;
  if (nextRowFilters?.length) next.rowFilters = nextRowFilters;
  else delete next.rowFilters;
  if (nextTop) next.top = nextTop;
  else delete next.top;
  if (nextCellFormats?.length) next.cellFormats = nextCellFormats;
  else delete next.cellFormats;
  return next;
}

function settle(before: CubeQueryV2, after: CubeQueryV2, cube?: CubeDef): CubeQueryV2 {
  const prevCols = nonMeasureColDims(before);
  const nextCols = nonMeasureColDims(after);
  const colsChanged = prevCols.length !== nextCols.length || prevCols.some((d, i) => d !== nextCols[i]);
  let q = colsChanged ? clearColumnRefs(after) : after;
  if (nextCols.length === 0 && q.totals?.columns) {
    q = { ...q, totals: { ...q.totals, columns: undefined } };
  }
  return tidy(q, cube);
}

function insertAt<T>(list: readonly T[], item: T, index?: number): T[] {
  if (index === undefined) return [...list, item];
  const at = Math.max(0, Math.min(index, list.length));
  return [...list.slice(0, at), item, ...list.slice(at)];
}

function updateDimSpec(q: CubeQueryV2, dim: string, spec: DimensionSpec, cube?: CubeDef): CubeQueryV2 {
  return tidy(
    {
      ...q,
      dimensions: {
        ...q.dimensions,
        [dim]: spec,
      },
    },
    cube,
  );
}

// ── Zone actions: place, move, reorder, remove, togglePageDimension ──────────

/** Places a dimension (or Measures) into `to` at optional `index`, checking all v2 limits. */
export function placeDimension(
  q0: CubeQueryV2,
  dim: string,
  to: Zone,
  index?: number,
  cube?: CubeDef,
): CubeQueryV2 | Refusal {
  if (dim === MEASURES_DIM) {
    return moveDimension(q0, MEASURES_DIM, measuresZone(q0), to, index, cube);
  }
  if (cube && !logicalDimension(cube, dim)) {
    return refuse("unknownDimension", `Unknown dimension “${dim}”.`, { dim });
  }

  let rows = [...q0.rows];
  let columns = [...q0.columns];
  let pages = [...(q0.pages ?? [])];
  const dimensions: Record<string, DimensionSpec> = { ...q0.dimensions };

  if (to === "pages") {
    if (!pages.includes(dim)) {
      if (pages.length >= MAX_PAGES) {
        return refuse("maxPages", `A maximum of ${MAX_PAGES} page filters is allowed.`, { max: MAX_PAGES });
      }
      const nextPlaced = new Set<string>([...rows.map((r) => r.dim), ...columns.map((c) => c.dim), ...pages, dim]);
      if (nextPlaced.size > MAX_PLACED_DIMS) {
        return refuse("maxPlacedDims", `A maximum of ${MAX_PLACED_DIMS} placed dimensions is allowed.`, { max: MAX_PLACED_DIMS });
      }
      pages = insertAt(pages, dim, index);
    } else if (index !== undefined) {
      pages = insertAt(pages.filter((d) => d !== dim), dim, index);
    }
    if (!dimensions[dim]) dimensions[dim] = { mode: "all" };
  } else {
    const other: Zone = to === "rows" ? "columns" : "rows";
    const targetList = to === "rows" ? rows : columns;
    const otherList = other === "rows" ? rows : columns;
    const alreadyOnTarget = targetList.some((e) => e.dim === dim);
    if (!alreadyOnTarget && targetList.length >= MAX_AXIS_DIMS) {
      return refuse("maxAxisDims", `A maximum of ${MAX_AXIS_DIMS} dimensions per axis is allowed.`, { max: MAX_AXIS_DIMS });
    }
    const nextOther = otherList.filter((e) => e.dim !== dim);
    const cleanedTarget = targetList.filter((e) => e.dim !== dim);
    // Default insertion on Columns puts a regular dimension right before Measures if Measures is last
    let insertIdx = index;
    if (insertIdx === undefined && to === "columns") {
      const mIdx = cleanedTarget.findIndex((e) => e.dim === MEASURES_DIM);
      if (mIdx >= 0 && mIdx === cleanedTarget.length - 1) insertIdx = mIdx;
    }
    const nextTarget = insertAt(cleanedTarget, { dim }, insertIdx);
    const nextPlaced = new Set<string>([
      ...(to === "rows" ? nextTarget : nextOther).map((e) => e.dim),
      ...(to === "columns" ? nextTarget : nextOther).map((e) => e.dim),
      ...pages,
    ]);
    if (nextPlaced.size > MAX_PLACED_DIMS) {
      return refuse("maxPlacedDims", `A maximum of ${MAX_PLACED_DIMS} placed dimensions is allowed.`, { max: MAX_PLACED_DIMS });
    }
    if (to === "rows") {
      rows = nextTarget;
      columns = nextOther;
    } else {
      columns = nextTarget;
      rows = nextOther;
    }
    dimensions[dim] = defaultSpecForAxis(cube, dim, dimensions[dim]);
  }

  return settle(q0, { ...q0, rows, columns, pages, dimensions }, cube);
}

/** Reorders a card within its current zone (`0..len-1`). */
export function reorderInZone(q0: CubeQueryV2, zone: Zone, dim: string, toIndex?: number): CubeQueryV2 {
  const list = axisDims(q0, zone);
  const curIdx = list.indexOf(dim);
  if (curIdx < 0) return q0;
  const rest = list.filter((d) => d !== dim);
  const clamped = toIndex === undefined ? rest.length : Math.max(0, Math.min(toIndex, rest.length));
  if (clamped === curIdx) return q0;
  const nextKeys = [...rest.slice(0, clamped), dim, ...rest.slice(clamped)];
  if (zone === "pages") return tidy({ ...q0, pages: nextKeys });
  const nextEntries = nextKeys.map((k) => ({ dim: k }));
  return settle(q0, zone === "rows" ? { ...q0, rows: nextEntries } : { ...q0, columns: nextEntries });
}

/** Removes a dimension from ONE zone (`Measures` can NEVER be removed). */
export function removeDimension(
  q0: CubeQueryV2,
  dim: string,
  zone: Zone,
  cube?: CubeDef,
): CubeQueryV2 | Refusal {
  if (dim === MEASURES_DIM) {
    return refuse("measuresNotRemovable", "Measures cannot be removed. A report needs at least one measure.");
  }
  let rows = [...q0.rows];
  let columns = [...q0.columns];
  let pages = [...(q0.pages ?? [])];
  const dimensions: Record<string, DimensionSpec> = { ...q0.dimensions };

  if (zone === "pages") {
    pages = pages.filter((d) => d !== dim);
    if (dimensions[dim]?.page) {
      const copy = { ...dimensions[dim] };
      delete copy.page;
      dimensions[dim] = copy;
    }
  } else if (zone === "rows") {
    rows = rows.filter((e) => e.dim !== dim);
  } else {
    columns = columns.filter((e) => e.dim !== dim);
  }

  return settle(q0, { ...q0, rows, columns, pages, dimensions }, cube);
}

/**
 * Moves a dimension (or `Measures`) from `from` (`"list"` or a `Zone`) to `to`
 * (`"list"` or a `Zone`), optionally at `targetIndex`.
 */
export function moveDimension(
  q0: CubeQueryV2,
  dim: string,
  from: Place,
  to: Place,
  targetIndex?: number,
  cube?: CubeDef,
): CubeQueryV2 | Refusal {
  if (to === "list") {
    if (dim === MEASURES_DIM) {
      return refuse("measuresNotRemovable", "Measures cannot be removed. A report needs at least one measure.");
    }
    if (from === "list") return q0;
    return removeDimension(q0, dim, from, cube);
  }

  if (from === "list") {
    return placeDimension(q0, dim, to, targetIndex, cube);
  }

  if (from === to) {
    return reorderInZone(q0, to, dim, targetIndex);
  }

  // Moving `Measures` between two different zones (always sits in exactly one zone)
  if (dim === MEASURES_DIM) {
    let rows = q0.rows.filter((e) => e.dim !== MEASURES_DIM);
    let columns = q0.columns.filter((e) => e.dim !== MEASURES_DIM);
    let pages = (q0.pages ?? []).filter((d) => d !== MEASURES_DIM);
    const dimensions: Record<string, DimensionSpec> = { ...q0.dimensions };
    if (from === "pages" && dimensions[MEASURES_DIM]) {
      delete dimensions[MEASURES_DIM];
    }
    if (to === "rows") {
      if (rows.length >= MAX_AXIS_DIMS) {
        return refuse("maxAxisDims", `A maximum of ${MAX_AXIS_DIMS} dimensions per axis is allowed.`, { max: MAX_AXIS_DIMS });
      }
      rows = insertAt(rows, { dim: MEASURES_DIM }, targetIndex);
    } else if (to === "columns") {
      if (columns.length >= MAX_AXIS_DIMS) {
        return refuse("maxAxisDims", `A maximum of ${MAX_AXIS_DIMS} dimensions per axis is allowed.`, { max: MAX_AXIS_DIMS });
      }
      columns = insertAt(columns, { dim: MEASURES_DIM }, targetIndex);
    } else {
      if (pages.length >= MAX_PAGES) {
        return refuse("maxPages", `A maximum of ${MAX_PAGES} page filters is allowed.`, { max: MAX_PAGES });
      }
      pages = insertAt(pages, MEASURES_DIM, targetIndex);
    }
    return settle(q0, { ...q0, rows, columns, pages, dimensions }, cube);
  }

  // Moving a regular dimension between two different zones
  let rows = [...q0.rows];
  let columns = [...q0.columns];
  let pages = [...(q0.pages ?? [])];
  const dimensions: Record<string, DimensionSpec> = { ...q0.dimensions };

  // Remove from source zone
  if (from === "rows") rows = rows.filter((e) => e.dim !== dim);
  else if (from === "columns") columns = columns.filter((e) => e.dim !== dim);
  else if (from === "pages") {
    pages = pages.filter((d) => d !== dim);
    if (dimensions[dim]?.page) {
      const copy = { ...dimensions[dim] };
      delete copy.page;
      dimensions[dim] = copy;
    }
  }

  // Insert into target zone (checking target limit)
  if (to === "pages") {
    const restPages = pages.filter((d) => d !== dim);
    if (!pages.includes(dim) && restPages.length >= MAX_PAGES) {
      return refuse("maxPages", `A maximum of ${MAX_PAGES} page filters is allowed.`, { max: MAX_PAGES });
    }
    pages = insertAt(restPages, dim, targetIndex);
    if (!dimensions[dim]) dimensions[dim] = { mode: "all" };
  } else {
    const dest = to === "rows" ? rows : columns;
    const other = to === "rows" ? columns : rows;
    if (!dest.some((e) => e.dim === dim) && dest.length >= MAX_AXIS_DIMS) {
      return refuse("maxAxisDims", `A maximum of ${MAX_AXIS_DIMS} dimensions per axis is allowed.`, { max: MAX_AXIS_DIMS });
    }
    const nextDest = insertAt(dest.filter((e) => e.dim !== dim), { dim }, targetIndex);
    const nextOther = other.filter((e) => e.dim !== dim);
    if (to === "rows") {
      rows = nextDest;
      columns = nextOther;
    } else {
      columns = nextDest;
      rows = nextOther;
    }
    dimensions[dim] = defaultSpecForAxis(cube, dim, dimensions[dim]);
  }

  const nextPlaced = new Set<string>([...rows.map((r) => r.dim), ...columns.map((c) => c.dim), ...pages]);
  if (nextPlaced.size > MAX_PLACED_DIMS) {
    return refuse("maxPlacedDims", `A maximum of ${MAX_PLACED_DIMS} placed dimensions is allowed.`, { max: MAX_PLACED_DIMS });
  }

  return settle(q0, { ...q0, rows, columns, pages, dimensions }, cube);
}

/** Card footer toggle: adds or removes the dimension as an additional page filter (keeps it on its axis). */
export function togglePageDimension(q0: CubeQueryV2, dim: string, cube?: CubeDef): CubeQueryV2 | Refusal {
  if (dim === MEASURES_DIM) {
    return moveDimension(q0, MEASURES_DIM, measuresZone(q0), "pages", undefined, cube);
  }
  const inPages = (q0.pages ?? []).includes(dim);
  if (inPages) return removeDimension(q0, dim, "pages", cube);
  return placeDimension(q0, dim, "pages", undefined, cube);
}

// ── Dimension card selection actions (modes, levels, members, expand, hierarchy)

/** Switches hierarchy on a dimension, clearing incompatible axis/page selections while keeping `timeFilter`. */
export function switchHierarchy(
  q0: CubeQueryV2,
  dim: string,
  hierarchyKey: string,
  cube?: CubeDef,
): CubeQueryV2 | Refusal {
  const ld = cube ? logicalDimension(cube, dim) : undefined;
  if (cube) {
    if (!ld) return refuse("unknownDimension", `Unknown dimension “${dim}”.`, { dim });
    if (!hierarchyOf(ld, hierarchyKey)) {
      return refuse("unknownHierarchy", `Unknown hierarchy “${hierarchyKey}”.`, { hierarchy: hierarchyKey });
    }
  }
  const prev = dimSpec(q0, dim);
  const currentKey = prev.hierarchy ?? ld?.defaultHierarchy ?? "default";
  if (currentKey === hierarchyKey) return q0;

  const nextSpec: DimensionSpec = {
    mode: "all",
    ...(hierarchyKey !== (ld?.defaultHierarchy ?? "default") ? { hierarchy: hierarchyKey } : {}),
    ...(prev.timeFilter ? { timeFilter: prev.timeFilter } : {}),
  };
  return updateDimSpec(q0, dim, nextSpec, cube);
}

/** Directly sets a dimension's axis mode (`all` | `level` | `members`). */
export function setDimensionMode(
  q0: CubeQueryV2,
  dim: string,
  mode: "all" | "level" | "members",
  opts?: { level?: string; members?: MemberRef[] },
  cube?: CubeDef,
): CubeQueryV2 | Refusal {
  const prev = dimSpec(q0, dim);
  if (mode === "members" && (opts?.members?.length ?? 0) > MAX_MEMBERS) {
    return refuse("maxMembers", `A maximum of ${MAX_MEMBERS} members can be selected individually.`, { max: MAX_MEMBERS });
  }
  if (cube && opts?.level) {
    const ld = logicalDimension(cube, dim);
    const hier = ld ? hierarchyOf(ld, prev.hierarchy) : undefined;
    if (hier && !hier.levels.some((l) => l.key === opts.level)) {
      return refuse("unknownLevel", `Unknown level “${opts.level}”.`, { level: opts.level });
    }
  }
  const preserved: Partial<DimensionSpec> = {
    ...(prev.hierarchy ? { hierarchy: prev.hierarchy } : {}),
    ...(prev.bookmarks?.length ? { bookmarks: prev.bookmarks } : {}),
    ...(prev.page ? { page: prev.page } : {}),
    ...(prev.timeFilter ? { timeFilter: prev.timeFilter } : {}),
  };
  let nextSpec: DimensionSpec;
  if (mode === "all") {
    nextSpec = { ...preserved, mode: "all" };
  } else if (mode === "level") {
    nextSpec = { ...preserved, mode: "level", ...(opts?.level ? { level: opts.level } : {}) };
  } else {
    const deduped = dedupRefs(opts?.members ?? []);
    nextSpec =
      deduped.length === 0
        ? { ...preserved, mode: "all" }
        : { ...preserved, mode: "members", ...(opts?.level ? { level: opts.level } : {}), members: deduped };
  }
  return updateDimSpec(q0, dim, nextSpec, cube);
}

/** Section 3 ("All hierarchy level members"): replaces current selection with all members at `levelKey`. */
export function selectLevel(
  q0: CubeQueryV2,
  dim: string,
  levelKey: string,
  hierarchyKey?: string,
  cube?: CubeDef,
): CubeQueryV2 | Refusal {
  const ld = cube ? logicalDimension(cube, dim) : undefined;
  const prev = dimSpec(q0, dim);
  const targetHierKey = hierarchyKey ?? prev.hierarchy ?? ld?.defaultHierarchy ?? "default";

  if (cube) {
    if (!ld) return refuse("unknownDimension", `Unknown dimension “${dim}”.`, { dim });
    const hier = hierarchyOf(ld, targetHierKey);
    if (!hier) return refuse("unknownHierarchy", `Unknown hierarchy “${targetHierKey}”.`, { hierarchy: targetHierKey });
    if (!hier.levels.some((l) => l.key === levelKey)) {
      return refuse("unknownLevel", `Unknown level “${levelKey}”.`, { level: levelKey });
    }
  }

  const currentHierKey = prev.hierarchy ?? ld?.defaultHierarchy ?? "default";
  const switchedHier = targetHierKey !== currentHierKey;
  const nextSpec: DimensionSpec = {
    mode: "level",
    level: levelKey,
    ...(targetHierKey !== (ld?.defaultHierarchy ?? "default") ? { hierarchy: targetHierKey } : {}),
    ...(!switchedHier && prev.bookmarks?.length ? { bookmarks: prev.bookmarks } : {}),
    ...(!switchedHier && prev.page ? { page: prev.page } : {}),
    ...(prev.timeFilter ? { timeFilter: prev.timeFilter } : {}),
  };
  return updateDimSpec(q0, dim, nextSpec, cube);
}

/**
 * Section 2 ("Select individual members"): additive chip toggle.
 * - Picking a chip in a different hierarchy switches to that hierarchy.
 * - Deselecting an expanded `All` parent hides only the `All` row (`hiddenParents`)
 *   and keeps its expanded children visible (eazyBI Section 2 rule).
 */
export function toggleAxisMember(
  q0: CubeQueryV2,
  dim: string,
  ref: MemberRef,
  opts?: { hierarchyKey?: string },
  cube?: CubeDef,
): CubeQueryV2 | Refusal {
  const ld = cube ? logicalDimension(cube, dim) : undefined;
  const prev = dimSpec(q0, dim);
  const currentHier = prev.hierarchy ?? ld?.defaultHierarchy ?? "default";
  const targetHier = opts?.hierarchyKey ?? currentHier;

  // Cross-hierarchy chip click: switch hierarchy and select this chip
  if (targetHier !== currentHier) {
    const switched = switchHierarchy(q0, dim, targetHier, cube);
    if (isRefusal(switched)) return switched;
    if (ref.t === "all") return switched;
    return setDimensionMode(switched, dim, "members", { members: [ref] }, cube);
  }

  // Special eazyBI rule: deselecting expanded All hides only the All parent row
  const allExpanded = Boolean(prev.expandAll || prev.expanded?.includes(ALL_MEMBER_KEY));
  if (ref.t === "all" && allExpanded && (prev.mode === "all" || (prev.mode === "members" && prev.members?.some((m) => m.t === "all")))) {
    const hidden = prev.hiddenParents ?? [];
    const nextHidden = hidden.includes(ALL_MEMBER_KEY)
      ? hidden.filter((p) => p !== ALL_MEMBER_KEY)
      : [...hidden, ALL_MEMBER_KEY];
    const nextSpec: DimensionSpec = { ...prev };
    if (nextHidden.length) nextSpec.hiddenParents = nextHidden;
    else delete nextSpec.hiddenParents;
    return updateDimSpec(q0, dim, nextSpec, cube);
  }

  // From mode === "level": clicking any individual chip replaces the level with that chip
  if (prev.mode === "level") {
    if (ref.t === "all") return setDimensionMode(q0, dim, "all", undefined, cube);
    return setDimensionMode(q0, dim, "members", { members: [ref] }, cube);
  }

  // From mode === "all": clicking All is a no-op; clicking another chip toggles it on additively
  if (prev.mode === "all") {
    if (ref.t === "all") return q0;
    return setDimensionMode(q0, dim, "members", { members: [{ t: "all" }, ref] }, cube);
  }

  // From mode === "members": toggle additively
  const current = prev.members ?? [];
  const exists = current.some((m) => sameMemberRef(m, ref));
  if (exists) {
    const remaining = current.filter((m) => !sameMemberRef(m, ref));
    if (remaining.length === 0) {
      return setDimensionMode(q0, dim, "all", undefined, cube);
    }
    return setDimensionMode(q0, dim, "members", { level: prev.level, members: remaining }, cube);
  }

  if (current.length >= MAX_MEMBERS) {
    return refuse("maxMembers", `A maximum of ${MAX_MEMBERS} members can be selected individually.`, { max: MAX_MEMBERS });
  }
  return setDimensionMode(q0, dim, "members", { level: prev.level, members: [...current, ref] }, cube);
}

/** Replaces the axis member selection with an explicit list of `MemberRef`s. */
export function setAxisMembers(
  q0: CubeQueryV2,
  dim: string,
  refs: MemberRef[],
  opts?: { level?: string; hierarchyKey?: string },
  cube?: CubeDef,
): CubeQueryV2 | Refusal {
  if (refs.length > MAX_MEMBERS) {
    return refuse("maxMembers", `A maximum of ${MAX_MEMBERS} members can be selected individually.`, { max: MAX_MEMBERS });
  }
  let q = q0;
  if (opts?.hierarchyKey) {
    const switched = switchHierarchy(q, dim, opts.hierarchyKey, cube);
    if (isRefusal(switched)) return switched;
    q = switched;
  }
  const deduped = dedupRefs(refs);
  if (deduped.length === 0 || (deduped.length === 1 && deduped[0]?.t === "all")) {
    return setDimensionMode(q, dim, "all", undefined, cube);
  }
  return setDimensionMode(q, dim, "members", { level: opts?.level, members: deduped }, cube);
}

// ── Expand, Collapse & Drill into level ──────────────────────────────────────

export function setExpanded(q0: CubeQueryV2, dim: string, expanded: string[]): CubeQueryV2 | Refusal {
  const unique = [...new Set(expanded)];
  if (unique.length > MAX_EXPANDED) {
    return refuse("maxExpanded", `A maximum of ${MAX_EXPANDED} expanded elements per dimension is allowed.`, { max: MAX_EXPANDED });
  }
  const prev = dimSpec(q0, dim);
  const nextSpec: DimensionSpec = { ...prev };
  delete nextSpec.expandAll;
  if (unique.length) nextSpec.expanded = unique;
  else delete nextSpec.expanded;
  return updateDimSpec(q0, dim, nextSpec);
}

function isExpandedChildPath(candidate: string, parentPath: string): boolean {
  if (parentPath === ALL_MEMBER_KEY) return true;
  return candidate === parentPath || candidate.startsWith(`${parentPath}/`);
}

export function toggleExpandedPath(
  q0: CubeQueryV2,
  dim: string,
  path: string,
  cube?: CubeDef,
): CubeQueryV2 | Refusal {
  if (cube) {
    const res = toggleExpand(cube, q0, dim, path);
    if (!res.ok) {
      return res.error.includes("aufgeklappte")
        ? refuse("maxExpanded", res.error, { max: MAX_EXPANDED })
        : refuse("engineError", res.error);
    }
    return tidy(res.query, cube);
  }
  const prev = dimSpec(q0, dim);
  const current = prev.expanded ?? [];
  if (current.includes(path)) {
    const remaining = current.filter((p) => !isExpandedChildPath(p, path));
    const remainingHidden = (prev.hiddenParents ?? []).filter((p) => !isExpandedChildPath(p, path));
    const nextSpec: DimensionSpec = { ...prev };
    delete nextSpec.expandAll;
    if (remaining.length) nextSpec.expanded = remaining;
    else delete nextSpec.expanded;
    if (remainingHidden.length) nextSpec.hiddenParents = remainingHidden;
    else delete nextSpec.hiddenParents;
    return updateDimSpec(q0, dim, nextSpec);
  }
  if (current.length >= MAX_EXPANDED) {
    return refuse("maxExpanded", `A maximum of ${MAX_EXPANDED} expanded elements per dimension is allowed.`, { max: MAX_EXPANDED });
  }
  return updateDimSpec(q0, dim, { ...prev, expanded: [...current, path] });
}

export function setExpandAll(q0: CubeQueryV2, dim: string, active: boolean): CubeQueryV2 {
  const prev = dimSpec(q0, dim);
  const nextSpec: DimensionSpec = { ...prev };
  delete nextSpec.expanded;
  if (active) {
    nextSpec.expandAll = true;
  } else {
    delete nextSpec.expandAll;
    delete nextSpec.hiddenParents;
    delete nextSpec.drilledLevel;
  }
  return updateDimSpec(q0, dim, nextSpec);
}

export function setDrilledLevel(
  q0: CubeQueryV2,
  dim: string,
  levelKey: string | undefined,
  cube?: CubeDef,
): CubeQueryV2 | Refusal {
  const prev = dimSpec(q0, dim);
  if (levelKey && cube) {
    const ld = logicalDimension(cube, dim);
    const hier = ld ? hierarchyOf(ld, prev.hierarchy) : undefined;
    if (hier && !hier.levels.some((l) => l.key === levelKey)) {
      return refuse("unknownLevel", `Unknown level “${levelKey}”.`, { level: levelKey });
    }
  }
  const nextSpec: DimensionSpec = { ...prev };
  delete nextSpec.expanded;
  delete nextSpec.expandAll;
  delete nextSpec.hiddenParents;
  if (levelKey && !(prev.mode === "level" && prev.level === levelKey)) {
    nextSpec.drilledLevel = levelKey;
  } else {
    delete nextSpec.drilledLevel;
  }
  return updateDimSpec(q0, dim, nextSpec, cube);
}

// ── Page filter selection (single & multiple, independent of axis) ───────────

export function setPageMembers(q0: CubeQueryV2, dim: string, refs: MemberRef[]): CubeQueryV2 | Refusal {
  const cleaned = dedupRefs(refs.filter((r) => r.t !== "all"));
  if (cleaned.length > MAX_MEMBERS) {
    return refuse("maxMembers", `A maximum of ${MAX_MEMBERS} members can be selected individually.`, { max: MAX_MEMBERS });
  }
  const prev = dimSpec(q0, dim);
  const nextSpec: DimensionSpec = { ...prev };
  if (cleaned.length === 0) {
    delete nextSpec.page;
  } else {
    nextSpec.page = { members: cleaned };
  }
  return updateDimSpec(q0, dim, nextSpec);
}

export function selectPageMemberSingle(q0: CubeQueryV2, dim: string, ref: MemberRef | null): CubeQueryV2 | Refusal {
  if (ref === null || ref.t === "all") return setPageMembers(q0, dim, []);
  return setPageMembers(q0, dim, [ref]);
}

export function togglePageMemberMulti(q0: CubeQueryV2, dim: string, ref: MemberRef): CubeQueryV2 | Refusal {
  if (ref.t === "all") return setPageMembers(q0, dim, []);
  const current = pageSelection(q0, dim);
  const exists = current.some((m) => sameMemberRef(m, ref));
  const next = exists ? current.filter((m) => !sameMemberRef(m, ref)) : [...current, ref];
  return setPageMembers(q0, dim, next);
}

// ── Time filter & Bookmarks ──────────────────────────────────────────────────

function validTimeBound(b: NonNullable<TimeFilter["from"]>): boolean {
  if (b.kind === "exact") return parseIsoDay(b.day) !== null;
  return Number.isInteger(b.offset) && b.offset >= -3650 && b.offset <= 3650;
}

export function setTimeFilter(
  q0: CubeQueryV2,
  filter: TimeFilter | null,
  dim = TIME_DIM_KEY,
  cube?: CubeDef,
): CubeQueryV2 | Refusal {
  if (cube) {
    const ld = logicalDimension(cube, dim);
    if (!ld || ld.kind !== "time") {
      return refuse("timeOnly", "Time filter can only be set on the Time dimension.");
    }
  } else if (dim !== TIME_DIM_KEY) {
    return refuse("timeOnly", "Time filter can only be set on the Time dimension.");
  }

  const prev = dimSpec(q0, dim);
  const nextSpec: DimensionSpec = { ...prev };
  if (!filter || (!filter.from && !filter.to)) {
    delete nextSpec.timeFilter;
    return updateDimSpec(q0, dim, nextSpec, cube);
  }
  if ((filter.from && !validTimeBound(filter.from)) || (filter.to && !validTimeBound(filter.to))) {
    return refuse("invalidTimeFilter", "Invalid date or offset in time filter.");
  }
  nextSpec.timeFilter = {
    ...(filter.from ? { from: filter.from } : {}),
    ...(filter.to ? { to: filter.to } : {}),
  };
  return updateDimSpec(q0, dim, nextSpec, cube);
}

export function addBookmark(
  q0: CubeQueryV2,
  dim: string,
  ref: MemberRef,
  alsoSelect = true,
): CubeQueryV2 | Refusal {
  if (ref.t === "all") return q0;
  const prev = dimSpec(q0, dim);
  const existing = prev.bookmarks ?? [];
  const hasBm = existing.some((b) => sameMemberRef(b, ref));
  if (!hasBm && existing.length >= MAX_BOOKMARKS) {
    return refuse("maxBookmarks", `A maximum of ${MAX_BOOKMARKS} bookmarks per dimension is allowed.`, { max: MAX_BOOKMARKS });
  }
  const bookmarks = hasBm ? existing : [...existing, ref];
  let q = updateDimSpec(q0, dim, { ...prev, bookmarks });
  if (alsoSelect) {
    const curSpec = dimSpec(q, dim);
    const alreadySelected =
      curSpec.mode === "members" && (curSpec.members ?? []).some((m) => sameMemberRef(m, ref));
    if (!alreadySelected) {
      if (curSpec.mode === "members") {
        if ((curSpec.members?.length ?? 0) >= MAX_MEMBERS) {
          return refuse("maxMembers", `A maximum of ${MAX_MEMBERS} members can be selected individually.`, { max: MAX_MEMBERS });
        }
        q = updateDimSpec(q, dim, { ...curSpec, members: [...(curSpec.members ?? []), ref] });
      } else {
        q = updateDimSpec(q, dim, { ...curSpec, mode: "members", members: [ref] });
      }
    }
  }
  return q;
}

export function removeBookmark(
  q0: CubeQueryV2,
  dim: string,
  ref: MemberRef,
  alsoDeselect = true,
): CubeQueryV2 | Refusal {
  const prev = dimSpec(q0, dim);
  const bookmarks = (prev.bookmarks ?? []).filter((b) => !sameMemberRef(b, ref));
  const nextSpec: DimensionSpec = { ...prev };
  if (bookmarks.length) nextSpec.bookmarks = bookmarks;
  else delete nextSpec.bookmarks;
  if (alsoDeselect && nextSpec.mode === "members" && nextSpec.members) {
    const remaining = nextSpec.members.filter((m) => !sameMemberRef(m, ref));
    if (remaining.length === 0) {
      nextSpec.mode = "all";
      delete nextSpec.members;
      delete nextSpec.level;
    } else {
      nextSpec.members = remaining;
    }
  }
  return updateDimSpec(q0, dim, nextSpec);
}

// ── Zone flags & display aliases ─────────────────────────────────────────────

export function setNonEmpty(q0: CubeQueryV2, target: "rows" | "pages", enabled: boolean): CubeQueryV2 {
  const cur = q0.nonEmpty ?? {};
  const next: NonNullable<CubeQueryV2["nonEmpty"]> = {
    ...cur,
    [target]: enabled,
  };
  return tidy({ ...q0, nonEmpty: next });
}

export function setHideEmpty(q0: CubeQueryV2, target: "rows" | "columns", enabled: boolean): CubeQueryV2 {
  const cur = q0.hideEmpty ?? {};
  const next: NonNullable<CubeQueryV2["hideEmpty"]> = {
    ...cur,
    [target]: enabled ? true : undefined,
  };
  return tidy({ ...q0, hideEmpty: next });
}

export function setTotals(q0: CubeQueryV2, target: "rows" | "columns", enabled: boolean): CubeQueryV2 {
  const cur = q0.totals ?? {};
  const next: NonNullable<CubeQueryV2["totals"]> = {
    ...cur,
    [target]: enabled,
  };
  return tidy({ ...q0, totals: next });
}

export function setMemberLabel(q0: CubeQueryV2, dim: string, memberKey: string, label: string | null): CubeQueryV2 {
  const prevMap = { ...(q0.memberLabels?.[dim] ?? {}) };
  const trimmed = label?.trim() ?? "";
  if (trimmed) prevMap[memberKey] = trimmed;
  else delete prevMap[memberKey];
  const nextAll = { ...(q0.memberLabels ?? {}) };
  if (Object.keys(prevMap).length) nextAll[dim] = prevMap;
  else delete nextAll[dim];
  return tidy({ ...q0, memberLabels: Object.keys(nextAll).length ? nextAll : undefined });
}

// ── Collapsed card summary ───────────────────────────────────────────────────

const REL_LABEL_MAP = new Map<RelativeTimeId, string>(RELATIVE_TIME_PRESETS.map((p) => [p.id, p.label]));

export interface DimensionSummary {
  mode: "all" | "level" | "members" | "drilled";
  hierarchyLabel?: string;
  levelLabel?: string;
  count?: number;
  singleLabel?: string;
  allLabel: string;
  hasTimeFilter: boolean;
}

/** Computes structured metadata for the collapsed card summary (localized by the UI). */
export function summarizeDimension(
  q: CubeQueryV2,
  ld: CubeLogicalDimension,
  memberLabel?: (key: string, level?: string) => string,
): DimensionSummary {
  const spec = dimSpec(q, ld.key);
  const hier = hierarchyOf(ld, spec.hierarchy) ?? ld.hierarchies[0];
  const allLabel = hier?.allMemberLabel ?? `All ${ld.label}`;
  const hierarchyLabel = hier && hier.key !== ld.defaultHierarchy ? hier.label : undefined;
  const hasTimeFilter = Boolean(spec.timeFilter && (spec.timeFilter.from || spec.timeFilter.to));

  const labelOfRef = (r: MemberRef): string => {
    if (r.t === "all") return allLabel;
    if (r.t === "rel") return REL_LABEL_MAP.get(r.id) ?? r.id;
    if (r.t === "cm") {
      return (
        q.memberLabels?.[ld.key]?.[r.k] ??
        q.calculatedMembers?.find((c) => c.dim === ld.key && c.key === r.k)?.label ??
        r.k
      );
    }
    if (r.k === NONE_MEMBER_KEY) return NONE_MEMBER_LABEL;
    return q.memberLabels?.[ld.key]?.[r.k] ?? memberLabel?.(r.k, r.l) ?? r.k;
  };

  if (spec.drilledLevel) {
    const lvl = hier?.levels.find((l) => l.key === spec.drilledLevel);
    return {
      mode: "drilled",
      hierarchyLabel,
      levelLabel: lvl?.label ?? spec.drilledLevel,
      allLabel,
      hasTimeFilter,
    };
  }

  if (spec.mode === "level") {
    const lvlKey = spec.level ?? hier?.levels[0]?.key;
    const lvl = hier?.levels.find((l) => l.key === lvlKey);
    return {
      mode: "level",
      hierarchyLabel,
      levelLabel: lvl?.label ?? lvlKey,
      allLabel,
      hasTimeFilter,
    };
  }

  if (spec.mode === "members") {
    const refs = spec.members ?? [];
    const regularLevels = new Set(
      refs.filter((r): r is Extract<MemberRef, { t: "m" }> => r.t === "m" && Boolean(r.l)).map((r) => r.l!),
    );
    const levelKey = spec.level ?? (regularLevels.size === 1 ? [...regularLevels][0] : undefined);
    const lvl = levelKey ? hier?.levels.find((l) => l.key === levelKey) : undefined;
    return {
      mode: "members",
      hierarchyLabel,
      levelLabel: lvl?.label,
      count: refs.length,
      singleLabel: refs.length === 1 && refs[0] ? labelOfRef(refs[0]) : undefined,
      allLabel,
      hasTimeFilter,
    };
  }

  return {
    mode: "all",
    hierarchyLabel,
    allLabel,
    hasTimeFilter,
  };
}
