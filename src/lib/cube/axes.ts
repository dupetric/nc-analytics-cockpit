/**
 * Stage 3 & Stage 4 of the v2 OLAP engine pipeline:
 *   - Stage 3: Page-filter & `timeFilter` resolution -> fact row bitmasks (`Uint8Array`)
 *     + cascading `Nonempty` page options (`cascadingPageMembers`).
 *   - Stage 4: Dimension axis resolution (All / Level / Members / Drilled / Expand-tree /
 *     HiddenParents / Relative Time / Calculated Members / Measures), N-dim cross-join
 *     and Nonempty pruning.
 *
 * Complexity:
 *   - Stage 3 (page mask): O(N * P) where N = `index.factCount`, P = active page filters (<= 8).
 *   - Cascading page options: O(P * N).
 *   - Stage 4 (axis resolution + nonempty cross-join): O(N_masked * prod(depth_d) + |R| + |C|),
 *     bounded by `CUBE_LIMITS.v2.maxCells` (40,000) and `maxColumnTuples` (80).
 *
 * PURE module: no `fs`, no `next/*`, importable from client, server and scripts.
 */

import { calcRefs, type ExprNode } from "./expr";
import {
  filterFactsByTimeRange,
  hierarchyTree,
  postingsOf,
  type CubeIndex,
  type HierarchyTree,
  type HierarchyTreeNode,
  type LevelColumn,
} from "./fact-index";
import { MdxQueryError } from "./mdx";
import type { CompiledCalculatedMembers } from "./member-expr";
import {
  CUBE_LIMITS,
  type AxisEntry,
  type CubeQueryV2,
  type DimensionSpec,
  type MemberRef,
} from "./query";
import {
  ALL_MEMBER_KEY,
  cubeDimension,
  cubeField,
  hierarchyOf,
  logicalDimension,
  MEASURES_DIM,
  NONE_MEMBER_KEY,
  NONE_MEMBER_LABEL,
  TIME_DIM_KEY,
  type CubeDef,
  type CubeField,
  type CubeHierarchy,
  type CubeLogicalDimension,
} from "./schema";
import {
  RELATIVE_TIME_PRESETS,
  resolveRelativeTime,
  resolveTimeFilter,
  type RelativeTimeId,
} from "./time";

export const AXIS_SEP = "\u0001";

export type AxisMemberKind =
  | "all"
  | "regular"
  | "none"
  | "calc_agg"
  | "calc_formula"
  | "relative"
  | "measure"
  | "others";

/** One resolved element on a row or column axis (with hierarchy metadata for inline +/-). */
export interface AxisMember {
  dim: string;
  hierarchy: string;
  key: string;
  path: string;
  label: string;
  level: string;
  /** Set on upgraded v1 legacy sub-level columns (e.g. `firstname`, `Zeit`, `Monat`). */
  fixedLevel?: string;
  depth: number;
  expandable: boolean;
  expanded: boolean;
  kind: AxisMemberKind;
  /** Level column key into which `leafMemberIds` index. */
  leafLevel?: string;
  /** Dense member IDs in `index.levels.get(leafLevel)` covered by this member. */
  leafMemberIds?: Int32Array;
  /** Inclusive ISO day bounds when `kind === "relative"`. */
  timeRange?: { from: string; to: string };
  /** Optional display override from a report-specific calculated member definition. */
  calcDecimals?: number;
  calcUnit?: string;
}

/** One row or column tuple after N-dimensional cross-join (0..4 dimensions). */
export interface AxisTuple {
  key: string;
  members: AxisMember[];
  /** True for calculated member rows/columns (both agg and formula in v1, formula/others in v2). */
  isSynthetic: boolean;
  /** True when at least one member is a `calc_formula` (requires formula evaluation, not bulk bucket). */
  hasFormulaMember: boolean;
  calcDecimals?: number;
  calcUnit?: string;
}

export interface DimPageFilter {
  dim: string;
  /** Length = `index.factCount`. `1` = fact passes this dimension's page filter. */
  mask: Uint8Array;
  formulaMemberKey?: string;
  formulaLevel?: string;
}

export interface PageFormulaBinding {
  dim: string;
  hierarchy: string;
  level: string;
  key: string;
}

export interface PageFilterState {
  /** Combined fact mask of all non-formula page filters, `timeFilter`, and v1 `(none)` exclusions. */
  mask: Uint8Array;
  /** Per-dimension masks so `tuple(expr, Dim=...)` can bypass only the overridden dimension's page filter. */
  byDim: ReadonlyMap<string, DimPageFilter>;
  /** `timeFilter`-only mask (when active) so `prevPeriod`/`shift` can step outside `timeFilter`. */
  timeFilterMask?: Uint8Array;
  /** v1 `(none)` exclusion mask across active axes and filters. */
  v1NoneMask?: Uint8Array;
  /** Formula calculated members placed in page filters (evaluated in CellContext). */
  pageFormulas: PageFormulaBinding[];
  /** Measures active for this query (filtered by `Measures` page selection when `Measures` is on pages). */
  activeMeasures: string[];
  /** Mask of facts that count toward regular totals in `compat: "v1"` (excludes formula-only dep facts). */
  v1RegularMask: Uint8Array;
}

export interface CubeResultField extends CubeField {
  /** v2: Logical dimension key (e.g. `"Time"` even when showing level `"Jahr"`). Omitted in v1. */
  dim?: string;
}

export interface ResolvedAxes {
  pageState: PageFilterState;
  measuresAxis: "columns" | "rows" | "pages";
  rowFields: CubeResultField[];
  columnFields: CubeResultField[];
  columnField?: CubeResultField;
  rowTuples: AxisTuple[];
  colTuples: AxisTuple[];
  /** All regular non-Measure column tuples BEFORE column cap (used for v1 `row.total`). */
  allRegularColTuples: AxisTuple[];
  hiddenColumns: number;
  neededBase: Set<string>;
}

/** Result of cascading `Nonempty` computation for page-filter dropdowns. */
export interface CascadingPageOption {
  dim: string;
  hierarchy: string;
  /** Available member keys at the default / finest level in canonical order. */
  keys: string[];
  /** Display labels parallel to `keys`. */
  labels: string[];
  /** Available member keys per level of the dimension's active hierarchy. */
  byLevel: Record<string, string[]>;
}

const REL_LABEL_MAP = new Map<RelativeTimeId, string>(RELATIVE_TIME_PRESETS.map((p) => [p.id, p.label]));

/** Collects all base (non-calculated) measures required to evaluate `selected`. */
export function neededBaseMeasures(selected: readonly string[], calc: ReadonlyMap<string, ExprNode>): Set<string> {
  const base = new Set<string>();
  const walk = (k: string): void => {
    const node = calc.get(k);
    if (!node) {
      base.add(k);
      return;
    }
    for (const ref of calcRefs(node)) walk(ref);
  };
  for (const k of selected) walk(k);
  return base;
}

/** True when fact `fi` has a valid (non-NaN / non-empty) value for at least one measure in `baseKeys`. */
export function factHasAnyBaseMeasure(index: CubeIndex, fi: number, baseKeys: readonly string[]): boolean {
  for (let i = 0; i < baseKeys.length; i++) {
    const mk = baseKeys[i];
    if (mk === undefined) continue;
    const col = index.measures.get(mk);
    if (!col) continue;
    if (col.kind === "distinctCount") {
      if ((col.valueIds[fi] ?? -1) >= 0) return true;
    } else {
      const v = col.values[fi];
      if (v !== undefined && !Number.isNaN(v)) return true;
    }
  }
  return false;
}

/** Builds a bitmask of length `index.factCount` marking facts that have at least one finite base measure. */
export function buildBaseMeasureMask(index: CubeIndex, baseSet: ReadonlySet<string>): Uint8Array {
  const out = new Uint8Array(index.factCount);
  for (const mk of baseSet) {
    const col = index.measures.get(mk);
    if (!col) continue;
    if (col.kind === "distinctCount") {
      const ids = col.valueIds;
      for (let fi = 0; fi < index.factCount; fi++) {
        if ((ids[fi] ?? -1) >= 0) out[fi] = 1;
      }
    } else {
      const vals = col.values;
      for (let fi = 0; fi < index.factCount; fi++) {
        const v = vals[fi];
        if (v !== undefined && !Number.isNaN(v)) out[fi] = 1;
      }
    }
  }
  return out;
}

function findLevelForMemberKey(
  index: CubeIndex,
  ld: CubeLogicalDimension,
  hierarchy: CubeHierarchy,
  memberKey: string,
  preferredLevel?: string,
): LevelColumn | undefined {
  if (preferredLevel) {
    const col = index.levels.get(preferredLevel);
    if (col) return col;
  }
  // Search active hierarchy levels from coarsest to finest for an exact key hit
  for (const l of hierarchy.levels) {
    const col = index.levels.get(l.key);
    if (col?.keyToId.has(memberKey)) return col;
  }
  // Fallback across other hierarchies of the same logical dimension (e.g. v1 cross-hierarchy filter)
  for (const h of ld.hierarchies) {
    for (const l of h.levels) {
      const col = index.levels.get(l.key);
      if (col?.keyToId.has(memberKey)) return col;
    }
  }
  const first = hierarchy.levels[0];
  return first ? index.levels.get(first.key) : undefined;
}

function markPostings(mask: Uint8Array, postings: Int32Array): void {
  for (let i = 0; i < postings.length; i++) {
    const fi = postings[i];
    if (fi !== undefined) mask[fi] = 1;
  }
}

function intersectMaskInPlace(target: Uint8Array, other: Uint8Array): void {
  for (let i = 0; i < target.length; i++) {
    if (target[i] === 1 && other[i] !== 1) target[i] = 0;
  }
}

/**
 * Evaluates a single dimension's `page.members` selection into a fact mask (`Uint8Array`)
 * and optional formula binding.
 *
 * - In `compat: "v1"`: refs targeting the SAME level are OR-ed, refs targeting DIFFERENT
 *   levels (from separate legacy filters merged by `upgradeQuery`, e.g. `Monat` + `Wochentag`)
 *   are AND-ed.
 * - In native v2: all selected page chips on one dimension are OR-ed (eazyBI multi-select).
 */
function buildDimPageMask(
  cube: CubeDef,
  index: CubeIndex,
  query: CubeQueryV2,
  dimKey: string,
  spec: DimensionSpec,
  compiled: CompiledCalculatedMembers | undefined,
  today: string,
): DimPageFilter | null {
  const page = spec.page;
  if (!page) return null;

  const factCount = index.factCount;
  const ld = logicalDimension(cube, dimKey);
  if (!ld) return null;
  const hierarchy = hierarchyOf(ld, spec.hierarchy) ?? ld.hierarchies[0];
  if (!hierarchy) return null;

  const refs = page.members;
  // Empty array represents an impossible/empty filter intersection (e.g. disjoint v1 filters)
  if (refs.length === 0) {
    return { dim: dimKey, mask: new Uint8Array(factCount) };
  }

  // Check for formula calculated members in page selection
  const formulaRefs = refs.filter((r): r is Extract<MemberRef, { t: "cm" }> => r.t === "cm" && Boolean(compiled?.exprs.has(r.k)));
  const nonFormulaRefs = refs.filter((r) => !(r.t === "cm" && compiled?.exprs.has(r.k)));

  const firstFormula = formulaRefs[0];
  if (firstFormula && nonFormulaRefs.length === 0) {
    const lvlKey = spec.level ?? hierarchy.levels[0]?.key ?? dimKey;
    const allPass = new Uint8Array(factCount);
    allPass.fill(1);
    return {
      dim: dimKey,
      mask: allPass,
      formulaMemberKey: firstFormula.k,
      formulaLevel: lvlKey,
    };
  }

  if (query.compat === "v1") {
    // Group by target level key: OR within same level, AND across distinct legacy levels
    const byLevel = new Map<string, MemberRef[]>();
    for (const ref of nonFormulaRefs) {
      if (ref.t === "all") continue;
      const lvl =
        ref.t === "m"
          ? (ref.l ?? spec.level ?? hierarchy.levels[0]?.key ?? dimKey)
          : (spec.level ?? hierarchy.levels[0]?.key ?? dimKey);
      const list = byLevel.get(lvl) ?? [];
      list.push(ref);
      byLevel.set(lvl, list);
    }

    const mask = new Uint8Array(factCount);
    mask.fill(1);
    for (const [lvlKey, lvlRefs] of byLevel) {
      const col = index.levels.get(lvlKey);
      if (!col) {
        mask.fill(0);
        break;
      }
      const allowedIds = new Uint8Array(col.keys.length);
      for (const ref of lvlRefs) {
        if (ref.t === "m") {
          const id = col.keyToId.get(ref.k);
          if (id !== undefined && id !== col.noneId) allowedIds[id] = 1;
        } else if (ref.t === "cm") {
          const leaves = compiled?.aggregates.get(ref.k);
          if (leaves) {
            for (const leaf of leaves) {
              const id = col.keyToId.get(leaf);
              if (id !== undefined && id !== col.noneId) allowedIds[id] = 1;
            }
          }
        }
      }
      const rowIds = col.rowMemberIds;
      for (let fi = 0; fi < factCount; fi++) {
        if (mask[fi] === 1 && allowedIds[rowIds[fi] ?? -1] !== 1) mask[fi] = 0;
      }
    }
    return { dim: dimKey, mask };
  }

  // Native v2: union of all selected chips on this dimension
  if (nonFormulaRefs.some((r) => r.t === "all")) {
    const allPass = new Uint8Array(factCount);
    allPass.fill(1);
    return { dim: dimKey, mask: allPass };
  }

  const mask = new Uint8Array(factCount);
  for (const ref of nonFormulaRefs) {
    if (ref.t === "rel") {
      const range = resolveRelativeTime(ref.id, today);
      const ids = filterFactsByTimeRange(index, range.from, range.to);
      markPostings(mask, ids);
    } else if (ref.t === "m") {
      const col = findLevelForMemberKey(index, ld, hierarchy, ref.k, ref.l ?? spec.level);
      if (!col) continue;
      const id = col.keyToId.get(ref.k);
      if (id !== undefined) markPostings(mask, postingsOf(col, id));
    } else if (ref.t === "cm") {
      const leaves = compiled?.aggregates.get(ref.k);
      if (!leaves) continue;
      const col = index.levels.get(spec.level ?? hierarchy.levels[0]?.key ?? dimKey);
      if (!col) continue;
      for (const leaf of leaves) {
        const id = col.keyToId.get(leaf);
        if (id !== undefined) markPostings(mask, postingsOf(col, id));
      }
    }
  }
  return { dim: dimKey, mask };
}

/**
 * Resolves Stage 3 (page filters + `timeFilter` + `Measures` on pages + v1 `(none)` exclusions).
 * Complexity: O(N * P) where N = `index.factCount`, P = active page filters (<= 8).
 */
export function buildPageFilterState(
  cube: CubeDef,
  index: CubeIndex,
  query: CubeQueryV2,
  calcMembers: ReadonlyMap<string, CompiledCalculatedMembers>,
  today: string,
): PageFilterState {
  const factCount = index.factCount;
  const mask = new Uint8Array(factCount);
  mask.fill(1);

  const byDim = new Map<string, DimPageFilter>();
  const pageFormulas: PageFormulaBinding[] = [];

  // Active measures (respecting `Measures` page filter when placed on pages)
  let activeMeasures = [...query.measures];
  const measuresSpec = query.dimensions[MEASURES_DIM];
  if (query.pages?.includes(MEASURES_DIM) && measuresSpec?.page?.members) {
    const refs = measuresSpec.page.members;
    if (refs.length > 0 && !refs.some((r) => r.t === "all")) {
      const picked = refs
        .filter((r): r is Extract<MemberRef, { t: "m" }> => r.t === "m")
        .map((r) => r.k)
        .filter((k) => query.measures.includes(k));
      if (picked.length > 0) activeMeasures = picked;
    }
  }

  // TimeFilter (inclusive date range)
  let timeFilterMask: Uint8Array | undefined;
  const timeSpec = query.dimensions[TIME_DIM_KEY];
  if (timeSpec?.timeFilter && (timeSpec.timeFilter.from || timeSpec.timeFilter.to)) {
    const resolved = resolveTimeFilter(timeSpec.timeFilter, today);
    timeFilterMask = new Uint8Array(factCount);
    const ids = filterFactsByTimeRange(index, resolved.from, resolved.to);
    markPostings(timeFilterMask, ids);
    intersectMaskInPlace(mask, timeFilterMask);
  }

  // Per-dimension page filters
  for (const [dimKey, spec] of Object.entries(query.dimensions)) {
    if (dimKey === MEASURES_DIM || !spec.page) continue;
    // In v1 compat mode, if a dimension is on an axis with a single fixedLevel AND also in pages,
    // its selection may include formula calculated members (whose dependencies must remain unmasked).
    const compiled = calcMembers.get(dimKey);
    if (query.compat === "v1" && spec.mode === "members" && spec.members) {
      const hasFormulaOnAxis = spec.members.some((r) => r.t === "cm" && compiled?.exprs.has(r.k));
      if (hasFormulaOnAxis) continue;
    }
    const pf = buildDimPageMask(cube, index, query, dimKey, spec, compiled, today);
    if (!pf) continue;
    byDim.set(dimKey, pf);
    if (pf.formulaMemberKey && pf.formulaLevel) {
      const ld = logicalDimension(cube, dimKey);
      const hier = ld ? (hierarchyOf(ld, spec.hierarchy)?.key ?? ld.defaultHierarchy) : "default";
      pageFormulas.push({
        dim: dimKey,
        hierarchy: hier,
        level: pf.formulaLevel,
        key: pf.formulaMemberKey,
      });
    } else {
      intersectMaskInPlace(mask, pf.mask);
    }
  }

  // v1 compat: facts lacking a dimension value (`NONE_MEMBER_KEY`) on any axis dim are excluded
  let v1NoneMask: Uint8Array | undefined;
  if (query.compat === "v1") {
    const axisLevels = new Set<string>();
    for (const entry of [...query.rows, ...query.columns]) {
      if (entry.dim === MEASURES_DIM) continue;
      const lvl = entry.fixedLevel ?? query.dimensions[entry.dim]?.level ?? entry.dim;
      axisLevels.add(lvl);
    }
    for (const lvl of axisLevels) {
      const col = index.levels.get(lvl);
      if (!col) {
        if (!v1NoneMask) v1NoneMask = new Uint8Array(factCount);
        v1NoneMask.fill(0);
        mask.fill(0);
        break;
      }
      if (col.noneId >= 0) {
        if (!v1NoneMask) {
          v1NoneMask = new Uint8Array(factCount);
          v1NoneMask.fill(1);
        }
        const rowIds = col.rowMemberIds;
        for (let fi = 0; fi < factCount; fi++) {
          if (rowIds[fi] === col.noneId) {
            v1NoneMask[fi] = 0;
            mask[fi] = 0;
          }
        }
      }
    }
  }

  // v1RegularMask: in v1 compat, facts that ONLY passed because an axis filter selected a formula
  // calculated member do NOT count toward regular totals (`countsAsRegular = false` in v1).
  const v1RegularMask = mask.slice();
  if (query.compat === "v1") {
    for (const entry of [...query.rows, ...query.columns]) {
      if (entry.dim === MEASURES_DIM) continue;
      const spec = query.dimensions[entry.dim];
      if (!spec || spec.mode !== "members" || !spec.members) continue;
      const lvl = entry.fixedLevel ?? spec.level ?? entry.dim;
      const col = index.levels.get(lvl);
      if (!col) {
        v1RegularMask.fill(0);
        continue;
      }
      const compiled = calcMembers.get(entry.dim);
      const allowedRegular = new Uint8Array(col.keys.length);
      for (const ref of spec.members) {
        if (ref.t === "m") {
          const id = col.keyToId.get(ref.k);
          if (id !== undefined && id !== col.noneId) allowedRegular[id] = 1;
        } else if (ref.t === "cm") {
          const agg = compiled?.aggregates.get(ref.k);
          if (agg) {
            for (const leaf of agg) {
              const id = col.keyToId.get(leaf);
              if (id !== undefined && id !== col.noneId) allowedRegular[id] = 1;
            }
          }
        }
      }
      const rowIds = col.rowMemberIds;
      for (let fi = 0; fi < factCount; fi++) {
        if (v1RegularMask[fi] === 1 && allowedRegular[rowIds[fi] ?? -1] !== 1) {
          v1RegularMask[fi] = 0;
        }
      }
    }
  }

  return {
    mask,
    byDim,
    ...(timeFilterMask ? { timeFilterMask } : {}),
    ...(v1NoneMask ? { v1NoneMask } : {}),
    pageFormulas,
    activeMeasures,
    v1RegularMask,
  };
}

/**
 * Computes cascading `Nonempty` page-filter options left-to-right across `query.pages`.
 * For page position `i`, returns every member that has data under filters `0..i-1`
 * (plus any active `timeFilter` and active base measures).
 *
 * Complexity: O(P * N) where P = `query.pages.length` (<= 8), N = `index.factCount`.
 */
export function cascadingPageMembers(
  cube: CubeDef,
  index: CubeIndex,
  query: CubeQueryV2,
  calc: ReadonlyMap<string, ExprNode>,
  calcMembers: ReadonlyMap<string, CompiledCalculatedMembers>,
  today: string,
): Record<string, CascadingPageOption> {
  const out: Record<string, CascadingPageOption> = {};
  const pages = query.pages ?? [];
  if (pages.length === 0) return out;

  const base = neededBaseMeasures(query.measures, calc);
  const runningMask = buildBaseMeasureMask(index, base);

  // Apply TimeFilter up front if present
  const timeSpec = query.dimensions[TIME_DIM_KEY];
  if (timeSpec?.timeFilter && (timeSpec.timeFilter.from || timeSpec.timeFilter.to)) {
    const resolved = resolveTimeFilter(timeSpec.timeFilter, today);
    const tfMask = new Uint8Array(index.factCount);
    markPostings(tfMask, filterFactsByTimeRange(index, resolved.from, resolved.to));
    intersectMaskInPlace(runningMask, tfMask);
  }

  const nonEmptyPages = query.nonEmpty?.pages === true;

  for (const dimKey of pages) {
    if (dimKey === MEASURES_DIM) {
      const mLabels = query.measures.map((mk) => cube.measures.find((m) => m.key === mk)?.label ?? mk);
      out[MEASURES_DIM] = {
        dim: MEASURES_DIM,
        hierarchy: "default",
        keys: [...query.measures],
        labels: mLabels,
        byLevel: { [MEASURES_DIM]: [...query.measures] },
      };
      continue;
    }

    const ld = logicalDimension(cube, dimKey);
    if (!ld) continue;
    const spec = query.dimensions[dimKey] ?? { mode: "all" as const };
    const hierarchy = hierarchyOf(ld, spec.hierarchy) ?? ld.hierarchies[0];
    if (!hierarchy) continue;

    const byLevel: Record<string, string[]> = {};
    let primaryKeys: string[] = [];
    let primaryLabels: string[] = [];

    for (let li = 0; li < hierarchy.levels.length; li++) {
      const lvl = hierarchy.levels[li];
      if (!lvl) continue;
      const col = index.levels.get(lvl.key);
      if (!col) {
        byLevel[lvl.key] = [];
        continue;
      }
      const seen = new Uint8Array(col.keys.length);
      if (nonEmptyPages) {
        const rowIds = col.rowMemberIds;
        for (let fi = 0; fi < index.factCount; fi++) {
          if (runningMask[fi] === 1) {
            const mid = rowIds[fi];
            if (mid !== undefined && mid >= 0) seen[mid] = 1;
          }
        }
      } else {
        seen.fill(1);
      }

      const keys: string[] = [];
      const labels: string[] = [];
      for (let id = 0; id < col.keys.length; id++) {
        if (seen[id] !== 1) continue;
        const k = col.keys[id];
        if (k === undefined) continue;
        if (query.compat === "v1" && k === NONE_MEMBER_KEY) continue;
        keys.push(k);
        labels.push(query.memberLabels?.[dimKey]?.[k] ?? col.labels[id] ?? k);
      }
      byLevel[lvl.key] = keys;
      if (li === hierarchy.levels.length - 1) {
        primaryKeys = keys;
        primaryLabels = labels;
      }
    }

    out[dimKey] = {
      dim: dimKey,
      hierarchy: hierarchy.key,
      keys: primaryKeys,
      labels: primaryLabels,
      byLevel,
    };

    // Cascade this page dimension's active selection onto subsequent dropdowns
    if (nonEmptyPages && spec.page) {
      const pf = buildDimPageMask(cube, index, query, dimKey, spec, calcMembers.get(dimKey), today);
      if (pf && !pf.formulaMemberKey) {
        intersectMaskInPlace(runningMask, pf.mask);
      }
    }
  }

  return out;
}

// ── Stage 4 helpers: resolving individual AxisEntry items & cross-join ───────

function orderMembersBySchema(schemaMembers: readonly string[] | undefined, seen: string[]): string[] {
  if (!schemaMembers || schemaMembers.length === 0) return seen;
  const set = new Set(seen);
  const schemaSet = new Set(schemaMembers);
  return [...schemaMembers.filter((m) => set.has(m)), ...seen.filter((m) => !schemaSet.has(m))];
}

function memberDisplayLabel(
  query: CubeQueryV2,
  dimKey: string,
  levelKey: string,
  memberKey: string,
  col: LevelColumn | undefined,
  cmLabel?: string,
): string {
  const alias = query.memberLabels?.[dimKey]?.[memberKey] ?? query.memberLabels?.[levelKey]?.[memberKey];
  if (alias) return alias;
  if (cmLabel) return cmLabel;
  if (memberKey === NONE_MEMBER_KEY) return NONE_MEMBER_LABEL;
  if (col) {
    const id = col.keyToId.get(memberKey);
    if (id !== undefined) return col.labels[id] ?? memberKey;
  }
  return memberKey;
}

function axisFieldForEntry(cube: CubeDef, query: CubeQueryV2, entry: AxisEntry, members: readonly AxisMember[]): CubeResultField {
  const dimTag = query.compat === "v1" ? {} : { dim: entry.dim };
  if (entry.dim === MEASURES_DIM) {
    return { key: MEASURES_DIM, label: MEASURES_DIM, dimension: MEASURES_DIM, ...dimTag };
  }
  if (entry.fixedLevel) {
    const cf = cubeField(cube, entry.fixedLevel);
    if (cf) return { ...cf, ...dimTag };
  }
  const spec = query.dimensions[entry.dim];
  if (query.compat === "v1") {
    const legacyKey = entry.fixedLevel ?? spec?.level ?? entry.dim;
    const cf = cubeField(cube, legacyKey);
    if (cf) return cf;
  }
  const ld = logicalDimension(cube, entry.dim);
  if (!ld) return { key: entry.dim, label: entry.dim, dimension: entry.dim, ...dimTag };
  const hier = hierarchyOf(ld, spec?.hierarchy) ?? ld.hierarchies[0];
  // Concept Question 3: single-level selection shows level label; mixed hierarchy levels show logical dimension label
  const distinctLevels = new Set(members.filter((m) => m.kind === "regular" || m.kind === "none").map((m) => m.level));
  const hasAll = members.some((m) => m.kind === "all");
  if (!hasAll && distinctLevels.size <= 1) {
    const lvlKey = [...distinctLevels][0] ?? spec?.level ?? hier?.levels[0]?.key;
    if (lvlKey) {
      const lvl = hier?.levels.find((l) => l.key === lvlKey);
      if (lvl) return { key: lvl.key, label: lvl.label, dimension: ld.label, ...dimTag };
    }
  }
  return { key: ld.key, label: ld.label, dimension: ld.label, ...dimTag };
}

function makeCalcMemberAxisItem(
  query: CubeQueryV2,
  dimKey: string,
  hierarchyKey: string,
  levelKey: string,
  fixedLevel: string | undefined,
  col: LevelColumn | undefined,
  compiled: CompiledCalculatedMembers,
  cm: NonNullable<CubeQueryV2["calculatedMembers"]>[number],
): AxisMember {
  const aggLeaves = compiled.aggregates.get(cm.key);
  const label = memberDisplayLabel(query, dimKey, levelKey, cm.key, col, cm.label);
  if (aggLeaves) {
    const leafIds: number[] = [];
    if (col) {
      for (const k of aggLeaves) {
        const id = col.keyToId.get(k);
        if (id !== undefined && !(query.compat === "v1" && id === col.noneId)) leafIds.push(id);
      }
      leafIds.sort((a, b) => a - b);
    }
    return {
      dim: dimKey,
      hierarchy: hierarchyKey,
      key: cm.key,
      path: `cm:${cm.key}`,
      label,
      level: levelKey,
      ...(fixedLevel ? { fixedLevel } : {}),
      depth: 0,
      expandable: false,
      expanded: false,
      kind: "calc_agg",
      ...(col ? { leafLevel: col.levelKey, leafMemberIds: Int32Array.from(leafIds) } : {}),
      ...(cm.decimals !== undefined ? { calcDecimals: cm.decimals } : {}),
      ...(cm.unit !== undefined ? { calcUnit: cm.unit } : {}),
    };
  }
  return {
    dim: dimKey,
    hierarchy: hierarchyKey,
    key: cm.key,
    path: `cm:${cm.key}`,
    label,
    level: levelKey,
    ...(fixedLevel ? { fixedLevel } : {}),
    depth: 0,
    expandable: false,
    expanded: false,
    kind: "calc_formula",
    ...(cm.decimals !== undefined ? { calcDecimals: cm.decimals } : {}),
    ...(cm.unit !== undefined ? { calcUnit: cm.unit } : {}),
  };
}

/** Resolves a single `AxisEntry` in `compat: "v1"` mode (exact v1 member order, `showEmpty`, `cm_*`). */
function resolveV1AxisEntry(
  cube: CubeDef,
  index: CubeIndex,
  query: CubeQueryV2,
  entry: AxisEntry,
  activeFactMask: Uint8Array,
  calcMembers: ReadonlyMap<string, CompiledCalculatedMembers>,
  isShowEmptySingleRow: boolean,
  activeMeasures: readonly string[],
): { regular: AxisMember[]; calculated: AxisMember[] } {
  if (entry.dim === MEASURES_DIM) {
    const regular: AxisMember[] = activeMeasures.map((mk) => {
      const m = cube.measures.find((x) => x.key === mk);
      return {
        dim: MEASURES_DIM,
        hierarchy: "default",
        key: mk,
        path: `${MEASURES_DIM}:${mk}`,
        label: m?.label ?? mk,
        level: MEASURES_DIM,
        depth: 0,
        expandable: false,
        expanded: false,
        kind: "measure",
      };
    });
    return { regular, calculated: [] };
  }

  const ld = logicalDimension(cube, entry.dim);
  const spec = query.dimensions[entry.dim];
  const levelKey = entry.fixedLevel ?? spec?.level ?? ld?.hierarchies[0]?.levels[0]?.key ?? entry.dim;
  const hierarchyKey = spec?.hierarchy ?? ld?.defaultHierarchy ?? "default";
  const col = index.levels.get(levelKey);
  const legacyDim = cubeDimension(cube, levelKey);
  const compiled = calcMembers.get(entry.dim);

  // Direct member selection filter for this level (if any)
  let directKeys: Set<string> | null = null;
  if (spec?.mode === "members" && (!spec.level || spec.level === levelKey)) {
    directKeys = new Set<string>();
    for (const r of spec.members ?? []) {
      if (r.t === "m" || r.t === "cm") directKeys.add(r.k);
    }
  } else if (spec?.page?.members) {
    const matchingLevelRefs = spec.page.members.filter(
      (r) => (r.t === "m" && (r.l === levelKey || (!r.l && !entry.fixedLevel))) || r.t === "cm",
    );
    if (matchingLevelRefs.length > 0) {
      directKeys = new Set<string>();
      for (const r of matchingLevelRefs) {
        if (r.t === "m" || r.t === "cm") directKeys.add(r.k);
      }
    }
  }

  const seenKeys: string[] = [];
  if (col) {
    if (isShowEmptySingleRow) {
      // v1 showEmpty (1 row dim): all non-none members across ALL facts in index, filtered only by this dim's own selection
      for (let id = 0; id < col.keys.length; id++) {
        if (id === col.noneId) continue;
        const k = col.keys[id];
        if (k === undefined) continue;
        if (directKeys && !directKeys.has(k)) continue;
        seenKeys.push(k);
      }
    } else {
      // Exact first-appearance order among masked facts having an active base measure
      const seenIds = new Uint8Array(col.keys.length);
      const rowIds = col.rowMemberIds;
      for (let fi = 0; fi < index.factCount; fi++) {
        if (activeFactMask[fi] !== 1) continue;
        const mid = rowIds[fi];
        if (mid === undefined || mid < 0 || mid === col.noneId || seenIds[mid] === 1) continue;
        const k = col.keys[mid];
        if (k === undefined) continue;
        if (directKeys && !directKeys.has(k)) continue;
        seenIds[mid] = 1;
        seenKeys.push(k);
      }
    }
  }

  const orderedKeys = orderMembersBySchema(legacyDim?.members, seenKeys);
  const regular: AxisMember[] = orderedKeys.map((k) => {
    const id = col?.keyToId.get(k) ?? -1;
    return {
      dim: entry.dim,
      hierarchy: hierarchyKey,
      key: k,
      path: `${levelKey}:${k}`,
      label: memberDisplayLabel(query, entry.dim, levelKey, k, col),
      level: levelKey,
      ...(entry.fixedLevel ? { fixedLevel: entry.fixedLevel } : {}),
      depth: 0,
      expandable: false,
      expanded: false,
      kind: "regular",
      ...(col && id >= 0 ? { leafLevel: col.levelKey, leafMemberIds: Int32Array.of(id) } : {}),
    };
  });

  // Active calculated members for this dimension
  const cmDefs = (query.calculatedMembers ?? []).filter(
    (cm) => cm.dim === entry.dim && (!cm.hierarchy || cm.hierarchy === hierarchyKey),
  );
  const calculated: AxisMember[] = [];
  if (compiled && cmDefs.length > 0) {
    for (const cm of cmDefs) {
      if (directKeys && !directKeys.has(cm.key)) continue;
      calculated.push(makeCalcMemberAxisItem(query, entry.dim, hierarchyKey, levelKey, entry.fixedLevel, col, compiled, cm));
    }
  }

  return { regular, calculated };
}

/** Checks whether a hierarchy tree node has at least one active finest-level leaf under `activeLeafFlags`. */
function nodeHasData(node: HierarchyTreeNode, activeLeafFlags: Uint8Array | null): boolean {
  if (!activeLeafFlags) return true;
  const leaves = node.leafMemberIds;
  for (let i = 0; i < leaves.length; i++) {
    const lid = leaves[i];
    if (lid !== undefined && activeLeafFlags[lid] === 1) return true;
  }
  return false;
}

/** Collects descendant nodes at `targetDepth` (or the node itself if already at/below `targetDepth`). */
function drillNodeToDepth(node: HierarchyTreeNode, targetDepth: number): HierarchyTreeNode[] {
  if (node.depth >= targetDepth || node.children.length === 0) return [node];
  const out: HierarchyTreeNode[] = [];
  for (const ch of node.children) {
    out.push(...drillNodeToDepth(ch, targetDepth));
  }
  return out;
}

/** Resolves a single `AxisEntry` in native v2 mode (All / Level / Members / Drilled / Expand / HiddenParents / Rel / cm_*). */
function resolveV2AxisEntry(
  cube: CubeDef,
  index: CubeIndex,
  query: CubeQueryV2,
  entry: AxisEntry,
  activeFactMask: Uint8Array,
  calcMembers: ReadonlyMap<string, CompiledCalculatedMembers>,
  nonEmpty: boolean,
  activeMeasures: readonly string[],
  today: string,
): AxisMember[] {
  if (entry.dim === MEASURES_DIM) {
    return activeMeasures.map((mk) => {
      const m = cube.measures.find((x) => x.key === mk);
      return {
        dim: MEASURES_DIM,
        hierarchy: "default",
        key: mk,
        path: `${MEASURES_DIM}:${mk}`,
        label: m?.label ?? mk,
        level: MEASURES_DIM,
        depth: 0,
        expandable: false,
        expanded: false,
        kind: "measure",
      };
    });
  }

  const ld = logicalDimension(cube, entry.dim);
  if (!ld) return [];
  const spec: DimensionSpec = query.dimensions[entry.dim] ?? { mode: "all" };
  const hierarchy = hierarchyOf(ld, spec.hierarchy) ?? ld.hierarchies[0];
  if (!hierarchy) return [];

  const tree: HierarchyTree | undefined = hierarchyTree(index, ld.key, hierarchy.key);
  const finestLevelKey = tree?.levels[tree.levels.length - 1] ?? hierarchy.levels[hierarchy.levels.length - 1]?.key ?? entry.dim;
  const finestCol = index.levels.get(finestLevelKey);
  const compiled = calcMembers.get(ld.key);
  const cmDefs = (query.calculatedMembers ?? []).filter(
    (cm) => cm.dim === ld.key && (!cm.hierarchy || cm.hierarchy === hierarchy.key),
  );
  const cmByKey = new Map(cmDefs.map((cm) => [cm.key, cm]));

  // Active leaf presence flags in finestCol under `activeFactMask` (O(N_masked))
  let activeLeafFlags: Uint8Array | null = null;
  if (nonEmpty && finestCol) {
    activeLeafFlags = new Uint8Array(finestCol.keys.length);
    const rowIds = finestCol.rowMemberIds;
    for (let fi = 0; fi < index.factCount; fi++) {
      if (activeFactMask[fi] === 1) {
        const lid = rowIds[fi];
        if (lid !== undefined && lid >= 0) activeLeafFlags[lid] = 1;
      }
    }
  }

  // If `entry.fixedLevel` is explicitly set in v2, resolve flat level directly
  if (entry.fixedLevel) {
    const col = index.levels.get(entry.fixedLevel);
    if (!col) return [];
    const seen = new Uint8Array(col.keys.length);
    if (nonEmpty) {
      const rowIds = col.rowMemberIds;
      for (let fi = 0; fi < index.factCount; fi++) {
        if (activeFactMask[fi] === 1) {
          const mid = rowIds[fi];
          if (mid !== undefined && mid >= 0) seen[mid] = 1;
        }
      }
    } else {
      seen.fill(1);
    }
    const out: AxisMember[] = [];
    for (let id = 0; id < col.keys.length; id++) {
      if (seen[id] !== 1) continue;
      const k = col.keys[id];
      if (k === undefined) continue;
      out.push({
        dim: ld.key,
        hierarchy: hierarchy.key,
        key: k,
        path: `${entry.fixedLevel}:${k}`,
        label: memberDisplayLabel(query, ld.key, entry.fixedLevel, k, col),
        level: entry.fixedLevel,
        fixedLevel: entry.fixedLevel,
        depth: 0,
        expandable: false,
        expanded: false,
        kind: k === NONE_MEMBER_KEY ? "none" : "regular",
        leafLevel: col.levelKey,
        leafMemberIds: Int32Array.of(id),
      });
    }
    return out;
  }

  const expandedSet = new Set(spec.expanded ?? []);
  const hiddenParentSet = new Set(spec.hiddenParents ?? []);
  const expandAll = spec.expandAll === true;

  type SelectedItem = { kind: "node"; node: HierarchyTreeNode } | { kind: "extra"; member: AxisMember };
  const roots: SelectedItem[] = [];

  if (spec.mode === "all") {
    if (tree && (tree.root.children.length > 0 || !nonEmpty)) {
      roots.push({ kind: "node", node: tree.root });
    }
  } else if (spec.mode === "level") {
    const targetLevel = spec.level ?? hierarchy.levels[0]?.key ?? ld.key;
    const nodes = tree?.byLevel.get(targetLevel) ?? [];
    for (const n of nodes) roots.push({ kind: "node", node: n });
  } else {
    // mode === "members": additive chip list
    for (const ref of spec.members ?? []) {
      if (ref.t === "all") {
        if (tree) roots.push({ kind: "node", node: tree.root });
      } else if (ref.t === "rel") {
        const range = resolveRelativeTime(ref.id, today);
        const relKey = `rel:${ref.id}`;
        const label = query.memberLabels?.[ld.key]?.[relKey] ?? REL_LABEL_MAP.get(ref.id) ?? ref.id;
        // Check nonEmpty for relative period against `activeFactMask`
        if (nonEmpty) {
          const ids = filterFactsByTimeRange(index, range.from, range.to);
          let hasAny = false;
          for (let i = 0; i < ids.length; i++) {
            const fi = ids[i];
            if (fi !== undefined && activeFactMask[fi] === 1) {
              hasAny = true;
              break;
            }
          }
          if (!hasAny) continue;
        }
        roots.push({
          kind: "extra",
          member: {
            dim: ld.key,
            hierarchy: range.hierarchy,
            key: relKey,
            path: relKey,
            label,
            level: "Tag",
            depth: 0,
            expandable: false,
            expanded: false,
            kind: "relative",
            timeRange: { from: range.from, to: range.to },
          },
        });
      } else if (ref.t === "cm") {
        const cm = cmByKey.get(ref.k);
        if (cm && compiled) {
          const lvlKey = spec.level ?? hierarchy.levels[0]?.key ?? ld.key;
          const lvlCol = index.levels.get(lvlKey);
          roots.push({
            kind: "extra",
            member: makeCalcMemberAxisItem(query, ld.key, hierarchy.key, lvlKey, undefined, lvlCol, compiled, cm),
          });
        }
      } else if (ref.t === "m" && tree) {
        let matched: HierarchyTreeNode[] | undefined;
        if (ref.l) {
          matched = tree.byLevelMember.get(ref.l)?.get(ref.k);
        } else if (spec.level) {
          matched = tree.byLevelMember.get(spec.level)?.get(ref.k);
        }
        if (!matched) {
          for (const lk of tree.levels) {
            const found = tree.byLevelMember.get(lk)?.get(ref.k);
            if (found && found.length > 0) {
              matched = found;
              break;
            }
          }
        }
        if (matched) {
          for (const n of matched) roots.push({ kind: "node", node: n });
        }
      }
    }
  }

  // Apply `drilledLevel` ("Drill into or expand") if specified
  const drilledTargetDepth = spec.drilledLevel
    ? hierarchy.levels.findIndex((l) => l.key === spec.drilledLevel) + 1
    : 0;

  const afterDrill: SelectedItem[] = [];
  for (const item of roots) {
    if (item.kind === "node" && drilledTargetDepth > 0 && item.node.depth < drilledTargetDepth) {
      for (const desc of drillNodeToDepth(item.node, drilledTargetDepth)) {
        afterDrill.push({ kind: "node", node: desc });
      }
    } else {
      afterDrill.push(item);
    }
  }

  // Walk DFS respecting `expanded`, `expandAll`, `hiddenParents`, and `nonEmpty`
  const out: AxisMember[] = [];
  const emittedPaths = new Set<string>();

  const toAxisMember = (node: HierarchyTreeNode, isExpanded: boolean): AxisMember => {
    const col = node.levelKey !== ALL_MEMBER_KEY ? index.levels.get(node.levelKey) : undefined;
    const label =
      node.key === ALL_MEMBER_KEY
        ? (query.memberLabels?.[ld.key]?.[ALL_MEMBER_KEY] ?? node.label)
        : memberDisplayLabel(query, ld.key, node.levelKey, node.key, col);
    return {
      dim: ld.key,
      hierarchy: hierarchy.key,
      key: node.key,
      path: node.path,
      label,
      level: node.levelKey,
      depth: node.depth,
      expandable: node.children.length > 0,
      expanded: isExpanded && node.children.length > 0,
      kind: node.key === ALL_MEMBER_KEY ? "all" : node.key === NONE_MEMBER_KEY ? "none" : "regular",
      ...(finestCol ? { leafLevel: finestCol.levelKey, leafMemberIds: node.leafMemberIds } : {}),
    };
  };

  const visitNode = (node: HierarchyTreeNode): void => {
    if (nonEmpty && !nodeHasData(node, activeLeafFlags)) return;
    const isExpanded = (expandAll && node.children.length > 0) || expandedSet.has(node.path);
    const isHidden = hiddenParentSet.has(node.path);
    if (!isHidden && !emittedPaths.has(node.path)) {
      emittedPaths.add(node.path);
      out.push(toAxisMember(node, isExpanded));
    }
    if (isExpanded) {
      for (const ch of node.children) visitNode(ch);
    }
  };

  for (const item of afterDrill) {
    if (item.kind === "node") {
      visitNode(item.node);
    } else if (!emittedPaths.has(item.member.path)) {
      emittedPaths.add(item.member.path);
      out.push(item.member);
    }
  }

  // In native v2 `mode: "level"`, also include active report-specific calculated members defined on this dim/hierarchy
  if (spec.mode === "level" && compiled && cmDefs.length > 0) {
    const lvlKey = spec.level ?? hierarchy.levels[0]?.key ?? ld.key;
    const lvlCol = index.levels.get(lvlKey);
    for (const cm of cmDefs) {
      const m = makeCalcMemberAxisItem(query, ld.key, hierarchy.key, lvlKey, undefined, lvlCol, compiled, cm);
      if (!emittedPaths.has(m.path)) {
        emittedPaths.add(m.path);
        out.push(m);
      }
    }
  }

  return out;
}

/**
 * Cross-joins N resolved axis member lists (`perDim`, length >= 1), pruning empty
 * combinations in a single O(N_masked * prod(depth)) pass when `nonEmpty === true`.
 */
function crossJoinAxis(
  index: CubeIndex,
  perDim: readonly (readonly AxisMember[])[],
  activeFactMask: Uint8Array,
  nonEmpty: boolean,
  isCompatV1: boolean,
): AxisTuple[] {
  const D = perDim.length;
  if (D === 0) {
    return [{ key: "", members: [], isSynthetic: false, hasFormulaMember: false }];
  }
  if (D === 1) {
    const only = perDim[0];
    if (!only) return [];
    return only.map((m) => {
      const isSynth = isCompatV1
        ? m.kind === "calc_agg" || m.kind === "calc_formula"
        : m.kind === "calc_formula" || m.kind === "others";
      return {
        key: m.key,
        members: [m],
        isSynthetic: isSynth,
        hasFormulaMember: m.kind === "calc_formula",
        ...(m.calcDecimals !== undefined ? { calcDecimals: m.calcDecimals } : {}),
        ...(m.calcUnit !== undefined ? { calcUnit: m.calcUnit } : {}),
      };
    });
  }

  if (perDim.some((list) => list.length === 0)) return [];

  // When nonEmpty is true, discover populated non-synthetic tuples in ONE scan over `activeFactMask`
  let populatedNonSynth: Set<string> | null = null;
  if (nonEmpty) {
    // Per dimension d: build lookup from fact -> matching non-formula axis member indices
    type DimFactMapper =
      | { kind: "always"; indices: number[] }
      | {
          kind: "leaf";
          col: LevelColumn | undefined;
          byLeaf: number[][];
          allIds: number[];
          rels: { idx: number; from: string; to: string }[];
        };

    const mappers: DimFactMapper[] = perDim.map((list) => {
      if (list.every((m) => m.kind === "measure" || m.kind === "calc_formula")) {
        const indices: number[] = [];
        list.forEach((m, idx) => {
          if (m.kind === "measure") indices.push(idx);
        });
        return { kind: "always", indices };
      }
      const firstLeaf = list.find((m) => m.leafLevel !== undefined);
      const col = firstLeaf?.leafLevel ? index.levels.get(firstLeaf.leafLevel) : undefined;
      const byLeaf: number[][] = col ? Array.from({ length: col.keys.length }, () => []) : [];
      const allIds: number[] = [];
      const rels: { idx: number; from: string; to: string }[] = [];
      list.forEach((m, idx) => {
        if (m.kind === "all") {
          allIds.push(idx);
        } else if (m.kind === "relative" && m.timeRange) {
          rels.push({ idx, from: m.timeRange.from, to: m.timeRange.to });
        } else if (m.leafMemberIds && col) {
          for (let i = 0; i < m.leafMemberIds.length; i++) {
            const lid = m.leafMemberIds[i];
            if (lid !== undefined && lid >= 0 && lid < byLeaf.length) {
              byLeaf[lid]?.push(idx);
            }
          }
        }
      });
      return { kind: "leaf", col, byLeaf, allIds, rels };
    });

    const popSet = new Set<string>();
    populatedNonSynth = popSet;
    const chosen: number[] = new Array<number>(D);
    const listsForFact: number[][] = new Array<number[]>(D);

    const emitFactCombos = (d: number): void => {
      if (d === D) {
        popSet.add(chosen.join(":"));
        return;
      }
      const arr = listsForFact[d];
      if (!arr) return;
      for (let i = 0; i < arr.length; i++) {
        const val = arr[i];
        if (val === undefined) continue;
        chosen[d] = val;
        emitFactCombos(d + 1);
      }
    };

    for (let fi = 0; fi < index.factCount; fi++) {
      if (activeFactMask[fi] !== 1) continue;
      let ok = true;
      for (let d = 0; d < D; d++) {
        const mp = mappers[d];
        if (!mp) {
          ok = false;
          break;
        }
        if (mp.kind === "always") {
          if (mp.indices.length === 0) {
            ok = false;
            break;
          }
          listsForFact[d] = mp.indices;
        } else {
          const mid = mp.col ? (mp.col.rowMemberIds[fi] ?? -1) : -1;
          const baseList = mid >= 0 ? (mp.byLeaf[mid] ?? []) : [];
          if (mp.rels.length === 0 && mp.allIds.length === 0) {
            if (baseList.length === 0) {
              ok = false;
              break;
            }
            listsForFact[d] = baseList;
          } else {
            const combined = [...mp.allIds, ...baseList];
            if (mp.rels.length > 0 && index.hasTime) {
              const day = index.uniqueDays[index.rowDayIds[fi] ?? -1];
              if (day) {
                for (const rel of mp.rels) {
                  if (day >= rel.from && day <= rel.to) combined.push(rel.idx);
                }
              }
            }
            if (combined.length === 0) {
              ok = false;
              break;
            }
            listsForFact[d] = combined;
          }
        }
      }
      if (ok) emitFactCombos(0);
    }
  }

  // Emit tuples in canonical cross-join order (dim 0 outer .. dim D-1 inner)
  const out: AxisTuple[] = [];
  const curIdx: number[] = new Array<number>(D);
  const curMembers: AxisMember[] = new Array<AxisMember>(D);

  const walk = (d: number, hasFormula: boolean, hasCalcAgg: boolean): void => {
    if (d === D) {
      if (populatedNonSynth && !hasFormula && !populatedNonSynth.has(curIdx.join(":"))) {
        return;
      }
      const members = curMembers.slice();
      // Preserve inner-most calculated member decimals/unit override (v1 parity)
      let calcDecimals: number | undefined;
      let calcUnit: string | undefined;
      for (let i = members.length - 1; i >= 0; i--) {
        const m = members[i];
        if (!m) continue;
        if (calcDecimals === undefined && m.calcDecimals !== undefined) calcDecimals = m.calcDecimals;
        if (calcUnit === undefined && m.calcUnit !== undefined) calcUnit = m.calcUnit;
      }
      const isSynth = isCompatV1 ? hasFormula || hasCalcAgg : hasFormula;
      out.push({
        key: members.map((m) => m.key).join(AXIS_SEP),
        members,
        isSynthetic: isSynth,
        hasFormulaMember: hasFormula,
        ...(calcDecimals !== undefined ? { calcDecimals } : {}),
        ...(calcUnit !== undefined ? { calcUnit } : {}),
      });
      return;
    }
    const list = perDim[d];
    if (!list) return;
    for (let i = 0; i < list.length; i++) {
      const m = list[i];
      if (!m) continue;
      curIdx[d] = i;
      curMembers[d] = m;
      walk(d + 1, hasFormula || m.kind === "calc_formula", hasCalcAgg || m.kind === "calc_agg");
    }
  };
  walk(0, false, false);
  return out;
}

/**
 * Resolves Stages 3 & 4 for a validated `CubeQueryV2` on `index`.
 * Enforces `maxColumnMembers` / `maxColumnTuples` and `maxCells` (40,000).
 */
export function resolveAxes(
  cube: CubeDef,
  index: CubeIndex,
  query: CubeQueryV2,
  calc: ReadonlyMap<string, ExprNode>,
  calcMembers: ReadonlyMap<string, CompiledCalculatedMembers>,
  today: string,
): ResolvedAxes {
  const pageState = buildPageFilterState(cube, index, query, calcMembers, today);
  const neededBase = neededBaseMeasures(pageState.activeMeasures, calc);
  const baseMask = buildBaseMeasureMask(index, neededBase);

  // Facts that pass page filters AND carry at least one needed base measure
  const activeMask = pageState.mask.slice();
  intersectMaskInPlace(activeMask, baseMask);

  // Regular facts in v1 compat (used to discover visible regular row/col members)
  const v1ActiveRegularMask = pageState.v1RegularMask.slice();
  intersectMaskInPlace(v1ActiveRegularMask, baseMask);

  const measuresOnRows = query.rows.some((e) => e.dim === MEASURES_DIM);
  const measuresOnCols = query.columns.some((e) => e.dim === MEASURES_DIM);
  const measuresAxis: "columns" | "rows" | "pages" = measuresOnRows
    ? "rows"
    : measuresOnCols
      ? "columns"
      : "pages";

  const isV1 = query.compat === "v1";
  const nonEmptyRows = isV1
    ? !(query.rows.length === 1 && query.nonEmpty?.rows === false)
    : query.nonEmpty?.rows !== false;

  // ── Resolve Row Axis ──────────────────────────────────────────────────────
  let rowTuples: AxisTuple[];
  let rowMembersPerDim: AxisMember[][];

  if (query.rows.length === 0) {
    rowMembersPerDim = [];
    rowTuples = [{ key: "", members: [], isSynthetic: false, hasFormulaMember: false }];
  } else if (isV1) {
    const showEmptySingle = query.rows.length === 1 && query.nonEmpty?.rows === false;
    const resolved = query.rows.map((e) =>
      resolveV1AxisEntry(cube, index, query, e, v1ActiveRegularMask, calcMembers, showEmptySingle, pageState.activeMeasures),
    );
    rowMembersPerDim = resolved.map((r) => [...r.regular, ...r.calculated]);

    if (query.rows.length === 1) {
      const r0 = resolved[0];
      rowTuples = r0
        ? [
            ...r0.regular.map((m) => ({ key: m.key, members: [m], isSynthetic: false, hasFormulaMember: false })),
            ...r0.calculated.map((m) => ({
              key: m.key,
              members: [m],
              isSynthetic: true,
              hasFormulaMember: m.kind === "calc_formula",
              ...(m.calcDecimals !== undefined ? { calcDecimals: m.calcDecimals } : {}),
              ...(m.calcUnit !== undefined ? { calcUnit: m.calcUnit } : {}),
            })),
          ]
        : [];
    } else {
      // Exact v1 2-dim row ordering: observed regular pairs in (rank[0], rank[1]) order,
      // then inner calculated members after each outer group, then outer calculated members × all inner!
      const e0 = query.rows[0];
      const e1 = query.rows[1];
      const r0 = resolved[0];
      const r1 = resolved[1];
      if (!e0 || !e1 || !r0 || !r1) {
        rowTuples = [];
      } else {
        const regMap0 = new Map(r0.regular.map((m) => [m.key, m]));
        const regMap1 = new Map(r1.regular.map((m) => [m.key, m]));
        const lvl0 = e0.fixedLevel ?? query.dimensions[e0.dim]?.level ?? e0.dim;
        const lvl1 = e1.fixedLevel ?? query.dimensions[e1.dim]?.level ?? e1.dim;
        const col0 = index.levels.get(lvl0);
        const col1 = index.levels.get(lvl1);

        const pairMap = new Map<string, [AxisMember, AxisMember]>();
        if (col0 && col1) {
          const ids0 = col0.rowMemberIds;
          const ids1 = col1.rowMemberIds;
          for (let fi = 0; fi < index.factCount; fi++) {
            if (v1ActiveRegularMask[fi] !== 1) continue;
            const k0 = col0.keys[ids0[fi] ?? -1];
            const k1 = col1.keys[ids1[fi] ?? -1];
            if (k0 === undefined || k1 === undefined) continue;
            const m0 = regMap0.get(k0);
            const m1 = regMap1.get(k1);
            if (!m0 || !m1) continue;
            const pk = k0 + AXIS_SEP + k1;
            if (!pairMap.has(pk)) pairMap.set(pk, [m0, m1]);
          }
        }

        const rawPairs = [...pairMap.entries()];
        const leg0 = cubeDimension(cube, lvl0);
        const leg1 = cubeDimension(cube, lvl1);
        const order0 = orderMembersBySchema(leg0?.members, [...new Set(rawPairs.map(([, [a]]) => a.key))]);
        const order1 = orderMembersBySchema(leg1?.members, [...new Set(rawPairs.map(([, [, b]]) => b.key))]);
        const rank0 = new Map(order0.map((k, idx) => [k, idx]));
        const rank1 = new Map(order1.map((k, idx) => [k, idx]));
        rawPairs.sort((a, b) => (rank0.get(a[1][0].key) ?? 0) - (rank0.get(b[1][0].key) ?? 0) || (rank1.get(a[1][1].key) ?? 0) - (rank1.get(b[1][1].key) ?? 0));

        let ordered: AxisTuple[] = rawPairs.map(([pk, [m0, m1]]) => ({
          key: pk,
          members: [m0, m1],
          isSynthetic: false,
          hasFormulaMember: false,
        }));

        if (r1.calculated.length > 0) {
          const grouped: AxisTuple[] = [];
          for (const outerKey of order0) {
            const outerMember = regMap0.get(outerKey);
            if (!outerMember) continue;
            for (const t of ordered) if (t.members[0]?.key === outerKey) grouped.push(t);
            for (const cm1 of r1.calculated) {
              grouped.push({
                key: outerKey + AXIS_SEP + cm1.key,
                members: [outerMember, cm1],
                isSynthetic: true,
                hasFormulaMember: cm1.kind === "calc_formula",
                ...(cm1.calcDecimals !== undefined ? { calcDecimals: cm1.calcDecimals } : {}),
                ...(cm1.calcUnit !== undefined ? { calcUnit: cm1.calcUnit } : {}),
              });
            }
          }
          ordered = grouped;
        }

        if (r0.calculated.length > 0) {
          const innerAll = [...r1.regular, ...r1.calculated];
          for (const cm0 of r0.calculated) {
            for (const inner of innerAll) {
              ordered.push({
                key: cm0.key + AXIS_SEP + inner.key,
                members: [cm0, inner],
                isSynthetic: true,
                hasFormulaMember: cm0.kind === "calc_formula" || inner.kind === "calc_formula",
                ...(inner.calcDecimals !== undefined
                  ? { calcDecimals: inner.calcDecimals }
                  : cm0.calcDecimals !== undefined
                    ? { calcDecimals: cm0.calcDecimals }
                    : {}),
                ...(inner.calcUnit !== undefined
                  ? { calcUnit: inner.calcUnit }
                  : cm0.calcUnit !== undefined
                    ? { calcUnit: cm0.calcUnit }
                    : {}),
              });
            }
          }
        }
        rowTuples = ordered;
      }
    }
  } else {
    rowMembersPerDim = query.rows.map((e) =>
      resolveV2AxisEntry(cube, index, query, e, activeMask, calcMembers, nonEmptyRows, pageState.activeMeasures, today),
    );
    rowTuples = crossJoinAxis(index, rowMembersPerDim, activeMask, nonEmptyRows, false);
  }

  // ── Resolve Column Axis ───────────────────────────────────────────────────
  let colMembersPerDim: AxisMember[][];
  let colTuples: AxisTuple[];
  let allRegularColTuples: AxisTuple[];
  let hiddenColumns = 0;

  if (query.columns.length === 0) {
    colMembersPerDim = [];
    colTuples = [{ key: "", members: [], isSynthetic: false, hasFormulaMember: false }];
    allRegularColTuples = colTuples;
  } else if (isV1) {
    const resolved = query.columns.map((e) =>
      resolveV1AxisEntry(cube, index, query, e, v1ActiveRegularMask, calcMembers, false, pageState.activeMeasures),
    );
    colMembersPerDim = resolved.map((r) => [...r.regular, ...r.calculated]);

    const nonMeasureEntries = query.columns.filter((e) => e.dim !== MEASURES_DIM);
    if (nonMeasureEntries.length === 0) {
      // Flat table: only Measures on columns
      const mRes = resolved[0];
      colTuples = mRes
        ? mRes.regular.map((m) => ({ key: m.key, members: [m], isSynthetic: false, hasFormulaMember: false }))
        : [];
      allRegularColTuples = colTuples;
    } else {
      // v1 cross table: [colDim, Measures] — cap colDim members at `CUBE_LIMITS.maxColumnMembers` (40)
      const cRes = resolved[0];
      const mRes = resolved[1];
      if (!cRes || !mRes) {
        colTuples = [];
        allRegularColTuples = [];
      } else {
        const combinedColDim = [...cRes.regular, ...cRes.calculated];
        hiddenColumns = Math.max(0, combinedColDim.length - CUBE_LIMITS.maxColumnMembers);
        const cappedColDim = combinedColDim.slice(0, CUBE_LIMITS.maxColumnMembers);

        allRegularColTuples = cRes.regular.map((cm) => ({
          key: cm.key,
          members: [cm],
          isSynthetic: false,
          hasFormulaMember: false,
        }));

        colTuples = [];
        for (const cm of cappedColDim) {
          const isSynth = cm.kind === "calc_agg" || cm.kind === "calc_formula";
          for (const mm of mRes.regular) {
            colTuples.push({
              key: cm.key + AXIS_SEP + mm.key,
              members: [cm, mm],
              isSynthetic: isSynth,
              hasFormulaMember: cm.kind === "calc_formula",
              ...(cm.calcDecimals !== undefined ? { calcDecimals: cm.calcDecimals } : {}),
              ...(cm.calcUnit !== undefined ? { calcUnit: cm.calcUnit } : {}),
            });
          }
        }
      }
    }
  } else {
    colMembersPerDim = query.columns.map((e) =>
      resolveV2AxisEntry(cube, index, query, e, activeMask, calcMembers, true, pageState.activeMeasures, today),
    );
    const fullCols = crossJoinAxis(index, colMembersPerDim, activeMask, true, false);
    allRegularColTuples = fullCols.filter((t) => !t.isSynthetic);
    hiddenColumns = Math.max(0, fullCols.length - CUBE_LIMITS.v2.maxColumnTuples);
    colTuples = hiddenColumns > 0 ? fullCols.slice(0, CUBE_LIMITS.v2.maxColumnTuples) : fullCols;
  }

  // Enforce v2 cell limit (`maxCells = 40,000`)
  if (!isV1 && rowTuples.length * colTuples.length > CUBE_LIMITS.v2.maxCells) {
    throw new MdxQueryError("Das Ergebnis überschreitet 40.000 Zellen – bitte Filter oder Ebenen einschränken.");
  }

  // Build axis field labels
  const rowFields = query.rows.map((e, i) => axisFieldForEntry(cube, query, e, rowMembersPerDim[i] ?? []));
  const columnFields = query.columns.map((e, i) => axisFieldForEntry(cube, query, e, colMembersPerDim[i] ?? []));
  const nonMeasureColIdx = query.columns.findIndex((e) => e.dim !== MEASURES_DIM);
  const columnField = nonMeasureColIdx >= 0 ? columnFields[nonMeasureColIdx] : undefined;

  return {
    pageState,
    measuresAxis,
    rowFields,
    columnFields,
    ...(columnField ? { columnField } : {}),
    rowTuples,
    colTuples,
    allRegularColTuples,
    hiddenColumns,
    neededBase,
  };
}
