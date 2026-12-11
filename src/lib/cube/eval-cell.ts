/**
 * Stage 5 of the v2 OLAP engine pipeline: Cell-Context Evaluator.
 *
 * Combines:
 *   1. Single-pass bulk aggregation over the page-masked facts (`O(N_masked * M_base)`)
 *      bucketed by spatial `(rowCoord, colCoord)` so regular cells resolve in O(1).
 *   2. On-demand inverted-index evaluator (`O(min_bucket_size)` per uncached lookup) for
 *      `tuple(...)`, `prevPeriod(...)`, `shift(...)`, `parent(...)`, `cumulative(...)`,
 *      `movingAvg(...)`, formula calculated members (on rows, columns or pages), and
 *      deduplicated totals / "All others" masks.
 *   3. Per-query memoization across all `(mask, measure, bindings, series)` tuples and a
 *      hard lookup budget (`CUBE_LIMITS.v2.maxTupleLookups = 50,000`).
 *
 * PURE module: no `fs`, no `next/*`, importable from client, server and scripts.
 */

import { AXIS_SEP, type AxisMember, type AxisTuple, type ResolvedAxes } from "./axes";
import {
  evalCalcExpr,
  exprSignature,
  exprUsesSeries,
  type ExprEvalHooks,
  type ExprNode,
  type TupleOverride,
} from "./expr";
import {
  aggregateMeasure,
  filterFactsByTimeRange,
  hierarchyTree,
  intersectSorted,
  postingsOf,
  type CubeIndex,
  type LevelColumn,
} from "./fact-index";
import { MdxQueryError } from "./mdx";
import { evalMemberExpr, type CompiledCalculatedMembers } from "./member-expr";
import { CUBE_LIMITS, type CubeQueryV2 } from "./query";
import {
  ALL_MEMBER_KEY,
  cubeMeasure,
  hierarchyOf,
  logicalDimension,
  TIME_DIM_KEY,
  type CubeDef,
  type CubeMeasure,
} from "./schema";
import { shiftTimeMember, shiftTimeMemberByUnit, type ShiftUnitLevel } from "./time";

export interface CellAgg {
  sum: number;
  count: number;
  min: number;
  max: number;
  distinct?: Set<number>;
}

/** One dimension/level constraint inside a `CellContext`. */
export type ContextBinding =
  | { kind: "all"; dim: string; hierarchy: string }
  | { kind: "levelMember"; dim: string; hierarchy: string; level: string; key: string; memberId: number; path?: string }
  | { kind: "leafSet"; dim: string; hierarchy: string; level: string; key: string; leafLevel: string; leafMemberIds: Int32Array; path?: string }
  | { kind: "timeRange"; dim: string; hierarchy: string; key: string; from: string; to: string }
  | { kind: "calcFormula"; dim: string; hierarchy: string; level: string; key: string; priority: "col" | "row" | "page" }
  | { kind: "empty"; dim: string; hierarchy: string; key: string };

/** Ordered series context along an axis (used by `cumulative(...)` and `movingAvg(...)` inside formulas). */
export interface SeriesContext {
  seriesKey: string;
  pos: number;
  contextAt: (pos: number) => CellContext;
}

/** Custom fact mask (used by deduplicated totals and "All others"). `rowMask` preserves row-subset bounds when `tuple` overrides a page filter. */
export interface CustomMaskSpec {
  id: string;
  mask: Uint8Array;
  rowMask?: Uint8Array;
}

/** Evaluation context for a single cell or sub-expression. */
export interface CellContext {
  measure: string;
  /** Bindings keyed by `fixedLevel ?? dim` (so v1 multi-level axes on one dim never collide). */
  bindings: ReadonlyMap<string, ContextBinding>;
  /** Dimensions explicitly overridden by `tuple`/`shift`/`parent` (bypass their own page filter). */
  overriddenDims?: ReadonlySet<string>;
  /** Optional custom fact mask (used by deduplicated totals and "All others"). */
  customMask?: CustomMaskSpec;
  /** Optional series position for `cumulative()` and `movingAvg()`. */
  series?: SeriesContext;
}

export interface CellEvaluator {
  /** Evaluates a grid cell `(rowTuple, colTuple)` (unrounded). */
  evalCell: (rowIdx: number, colIdx: number, measureKey: string, series?: SeriesContext) => number | null;
  /** Evaluates a cell at a row tuple with a custom column coordinate or unbound columns (row total). */
  evalAtRow: (rowTuple: AxisTuple | null, colTuple: AxisTuple | null, measureKey: string, customMask?: CustomMaskSpec, series?: SeriesContext) => number | null;
  /** Evaluates a measure directly in an explicit `CellContext`. */
  evalContext: (ctx: CellContext) => number | null;
  /** Evaluates a time-shifted version of a cell (`monthAgo` / `yearAgo` Add calculated columns). */
  evalTimeAgo: (rowTuple: AxisTuple, colTuple: AxisTuple | null, measureKey: string, unit: ShiftUnitLevel, offset: number) => number | null;
  /** Builds a `CellContext` for a `(rowTuple, colTuple, measureKey)` pair. */
  buildContext: (rowTuple: AxisTuple | null, colTuple: AxisTuple | null, measureKey: string, customMask?: CustomMaskSpec, series?: SeriesContext) => CellContext;
  /** Number of on-demand tuple/shift/parent lookups performed so far (for diagnostics / budget tests). */
  getTupleLookupCount: () => number;
}

function readAggValue(agg: CellAgg | undefined, m: CubeMeasure): number | null {
  if (!agg) return null;
  if (m.aggregate === "distinctCount") {
    return agg.distinct && agg.distinct.size > 0 ? agg.distinct.size : null;
  }
  if (agg.count === 0) return null;
  let v: number;
  switch (m.aggregate) {
    case "avg":
      v = agg.sum / agg.count;
      break;
    case "min":
      v = agg.min;
      break;
    case "max":
      v = agg.max;
      break;
    default:
      v = agg.sum;
      break;
  }
  return v === 0 ? 0 : v;
}

function addNumericToAgg(agg: CellAgg | undefined, v: number): CellAgg {
  if (!agg) return { sum: v, count: 1, min: v, max: v };
  agg.sum += v;
  agg.count += 1;
  if (v < agg.min) agg.min = v;
  if (v > agg.max) agg.max = v;
  return agg;
}

function addDistinctToAgg(agg: CellAgg | undefined, vid: number): CellAgg {
  if (!agg) {
    const distinct = new Set<number>();
    distinct.add(vid);
    return { sum: 0, count: 0, min: Infinity, max: -Infinity, distinct };
  }
  if (!agg.distinct) agg.distinct = new Set<number>();
  agg.distinct.add(vid);
  return agg;
}

function bindingKeyOf(m: AxisMember): string {
  return m.fixedLevel ?? m.dim;
}

function axisMemberToBinding(
  index: CubeIndex,
  m: AxisMember,
  priority: "col" | "row",
): ContextBinding {
  if (m.kind === "all") {
    return { kind: "all", dim: m.dim, hierarchy: m.hierarchy };
  }
  if (m.kind === "calc_formula") {
    return { kind: "calcFormula", dim: m.dim, hierarchy: m.hierarchy, level: m.level, key: m.key, priority };
  }
  if (m.kind === "relative" && m.timeRange) {
    return { kind: "timeRange", dim: m.dim, hierarchy: m.hierarchy, key: m.key, from: m.timeRange.from, to: m.timeRange.to };
  }
  if (m.kind === "calc_agg") {
    if (!m.leafLevel || !m.leafMemberIds || m.leafMemberIds.length === 0) {
      return { kind: "empty", dim: m.dim, hierarchy: m.hierarchy, key: m.key };
    }
    return {
      kind: "leafSet",
      dim: m.dim,
      hierarchy: m.hierarchy,
      level: m.level,
      key: m.key,
      leafLevel: m.leafLevel,
      leafMemberIds: m.leafMemberIds,
      path: m.path,
    };
  }
  // Regular or `(none)` member: prefer exact levelMember lookup when direct, else leafSet
  const col = index.levels.get(m.level);
  if (col) {
    const mid = col.keyToId.get(m.key);
    if (mid !== undefined) {
      return {
        kind: "levelMember",
        dim: m.dim,
        hierarchy: m.hierarchy,
        level: m.level,
        key: m.key,
        memberId: mid,
        path: m.path,
      };
    }
  }
  if (m.leafLevel && m.leafMemberIds && m.leafMemberIds.length > 0) {
    return {
      kind: "leafSet",
      dim: m.dim,
      hierarchy: m.hierarchy,
      level: m.level,
      key: m.key,
      leafLevel: m.leafLevel,
      leafMemberIds: m.leafMemberIds,
      path: m.path,
    };
  }
  return { kind: "empty", dim: m.dim, hierarchy: m.hierarchy, key: m.key };
}

function bindingSig(key: string, b: ContextBinding): string {
  switch (b.kind) {
    case "all":
      return `${key}=*`;
    case "empty":
      return `${key}=!`;
    case "levelMember":
      return `${key}=L:${b.level}:${b.memberId}`;
    case "leafSet":
      return `${key}=S:${b.leafLevel}:${b.path ?? b.key}`;
    case "timeRange":
      return `${key}=T:${b.from}..${b.to}`;
    case "calcFormula":
      return `${key}=F:${b.key}`;
  }
}

// ── Spatial bulk grid (single pass over page-masked facts) ───────────────────

interface SpatialIndexer {
  spatialCount: number;
  /** Maps original tuple index -> spatial index (`-1` for formula/synthetic tuples). */
  tupleToSpatial: Int32Array;
  /** Computes matching spatial indices for fact `fi` into `out` (returns count written). */
  matchFact: (fi: number, out: number[]) => number;
}

function buildSpatialIndexer(index: CubeIndex, tuples: readonly AxisTuple[]): SpatialIndexer {
  const tupleToSpatial = new Int32Array(tuples.length);
  tupleToSpatial.fill(-1);

  const spatialTuples: AxisMember[][] = [];
  const sigToSpatial = new Map<string, number>();

  for (let i = 0; i < tuples.length; i++) {
    const t = tuples[i];
    if (!t || t.hasFormulaMember) continue;
    const nonMeasure = t.members.filter((m) => m.kind !== "measure");
    const sig = nonMeasure.map((m) => `${m.fixedLevel ?? m.dim}:${m.path}`).join(AXIS_SEP);
    let sid = sigToSpatial.get(sig);
    if (sid === undefined) {
      sid = spatialTuples.length;
      sigToSpatial.set(sig, sid);
      spatialTuples.push(nonMeasure);
    }
    tupleToSpatial[i] = sid;
  }

  const spatialCount = spatialTuples.length;
  const firstSpatial = spatialTuples[0];
  if (spatialCount === 0 || !firstSpatial) {
    return { spatialCount: 0, tupleToSpatial, matchFact: () => 0 };
  }

  const D = firstSpatial.length;
  if (D === 0) {
    // 0 spatial dimensions -> every fact belongs to spatial slot 0
    return {
      spatialCount: 1,
      tupleToSpatial,
      matchFact: (_fi, out) => {
        out[0] = 0;
        return 1;
      },
    };
  }

  // Per spatial dimension d: assign dense IDs to unique AxisMembers and index them by leaf ID / day range
  type DimMatcher = {
    col: LevelColumn | undefined;
    byLeaf: number[][];
    allIds: number[];
    rels: { id: number; from: string; to: string }[];
  };

  const dimPathToId: Map<string, number>[] = Array.from({ length: D }, () => new Map());
  const dimMembers: AxisMember[][] = Array.from({ length: D }, () => []);
  const comboMap = new Map<string, number>();

  for (let sid = 0; sid < spatialCount; sid++) {
    const members = spatialTuples[sid];
    if (!members) continue;
    const ids: number[] = new Array<number>(D);
    for (let d = 0; d < D; d++) {
      const m = members[d];
      const pMap = dimPathToId[d];
      const dList = dimMembers[d];
      if (!m || !pMap || !dList) continue;
      let mid = pMap.get(m.path);
      if (mid === undefined) {
        mid = dList.length;
        pMap.set(m.path, mid);
        dList.push(m);
      }
      ids[d] = mid;
    }
    comboMap.set(D === 1 ? String(ids[0]) : ids.join(":"), sid);
  }

  const matchers: DimMatcher[] = dimMembers.map((members) => {
    const firstLeaf = members.find((m) => m.leafLevel !== undefined);
    const col = firstLeaf?.leafLevel ? index.levels.get(firstLeaf.leafLevel) : undefined;
    const byLeaf: number[][] = col ? Array.from({ length: col.keys.length }, () => []) : [];
    const allIds: number[] = [];
    const rels: { id: number; from: string; to: string }[] = [];

    members.forEach((m, id) => {
      if (m.kind === "all") {
        allIds.push(id);
      } else if (m.kind === "relative" && m.timeRange) {
        rels.push({ id, from: m.timeRange.from, to: m.timeRange.to });
      } else if (m.leafMemberIds && col) {
        for (let i = 0; i < m.leafMemberIds.length; i++) {
          const lid = m.leafMemberIds[i];
          if (lid !== undefined && lid >= 0 && lid < byLeaf.length) {
            byLeaf[lid]?.push(id);
          }
        }
      }
    });
    return { col, byLeaf, allIds, rels };
  });

  // Fast path for D === 1 (most common case: zero string allocation in hot loop!)
  if (D === 1) {
    const mp = matchers[0];
    const dm0 = dimMembers[0];
    if (!mp || !dm0) return { spatialCount: 0, tupleToSpatial, matchFact: () => 0 };
    const idToSpatial = new Int32Array(dm0.length);
    for (let id = 0; id < dm0.length; id++) {
      idToSpatial[id] = comboMap.get(String(id)) ?? -1;
    }
    return {
      spatialCount,
      tupleToSpatial,
      matchFact: (fi, out) => {
        let count = 0;
        for (let i = 0; i < mp.allIds.length; i++) {
          const aid = mp.allIds[i];
          const s = aid !== undefined ? (idToSpatial[aid] ?? -1) : -1;
          if (s >= 0) out[count++] = s;
        }
        if (mp.col) {
          const leafId = mp.col.rowMemberIds[fi] ?? -1;
          if (leafId >= 0) {
            const hits = mp.byLeaf[leafId];
            if (hits) {
              for (let i = 0; i < hits.length; i++) {
                const hid = hits[i];
                const s = hid !== undefined ? (idToSpatial[hid] ?? -1) : -1;
                if (s >= 0) out[count++] = s;
              }
            }
          }
        }
        if (mp.rels.length > 0 && index.hasTime) {
          const day = index.uniqueDays[index.rowDayIds[fi] ?? -1];
          if (day) {
            for (let i = 0; i < mp.rels.length; i++) {
              const rel = mp.rels[i];
              if (rel && day >= rel.from && day <= rel.to) {
                const s = idToSpatial[rel.id] ?? -1;
                if (s >= 0) out[count++] = s;
              }
            }
          }
        }
        return count;
      },
    };
  }

  // Generic N-dim spatial matcher (D = 2..4)
  const listsPerDim: number[][] = Array.from({ length: D }, () => []);
  const chosen: number[] = new Array<number>(D);
  return {
    spatialCount,
    tupleToSpatial,
    matchFact: (fi, out) => {
      for (let d = 0; d < D; d++) {
        const mp = matchers[d];
        const list = listsPerDim[d];
        if (!mp || !list) return 0;
        list.length = 0;
        for (let i = 0; i < mp.allIds.length; i++) {
          const aid = mp.allIds[i];
          if (aid !== undefined) list.push(aid);
        }
        if (mp.col) {
          const leafId = mp.col.rowMemberIds[fi] ?? -1;
          if (leafId >= 0) {
            const hits = mp.byLeaf[leafId];
            if (hits) {
              for (let i = 0; i < hits.length; i++) {
                const hid = hits[i];
                if (hid !== undefined) list.push(hid);
              }
            }
          }
        }
        if (mp.rels.length > 0 && index.hasTime) {
          const day = index.uniqueDays[index.rowDayIds[fi] ?? -1];
          if (day) {
            for (let i = 0; i < mp.rels.length; i++) {
              const rel = mp.rels[i];
              if (rel && day >= rel.from && day <= rel.to) list.push(rel.id);
            }
          }
        }
        if (list.length === 0) return 0;
      }

      let count = 0;
      const emit = (d: number): void => {
        if (d === D) {
          const sid = comboMap.get(chosen.join(":"));
          if (sid !== undefined) out[count++] = sid;
          return;
        }
        const arr = listsPerDim[d];
        if (!arr) return;
        for (let i = 0; i < arr.length; i++) {
          const val = arr[i];
          if (val === undefined) continue;
          chosen[d] = val;
          emit(d + 1);
        }
      };
      emit(0);
      return count;
    },
  };
}

/**
 * Creates a Stage-5 `CellEvaluator` for the resolved axes:
 *   - Runs ONE bulk scan over page-masked facts into the spatial `(row × col × baseMeasure)` grid.
 *   - Serves all formula, `tuple`, `shift`, `parent`, `cumulative`, `movingAvg` and total lookups
 *     via the inverted index with memoization and a hard lookup budget.
 */
export function createCellEvaluator(
  cube: CubeDef,
  index: CubeIndex,
  query: CubeQueryV2,
  axes: ResolvedAxes,
  calc: ReadonlyMap<string, ExprNode>,
  calcMembers: ReadonlyMap<string, CompiledCalculatedMembers>,
  maxTupleLookups: number = CUBE_LIMITS.v2.maxTupleLookups,
): CellEvaluator {
  const { pageState, rowTuples, colTuples, neededBase } = axes;
  const baseList = [...neededBase];
  const baseIdxMap = new Map<string, number>(baseList.map((k, i) => [k, i]));
  const baseCols = baseList.map((k) => index.measures.get(k));
  const hasPageFormulas = pageState.pageFormulas.length > 0;

  // ── 1. Single-pass bulk aggregation (`O(N_masked * M_base)`) ──────────────
  const rowIndexer = buildSpatialIndexer(index, rowTuples);
  const colIndexer = buildSpatialIndexer(index, colTuples);
  const SR = rowIndexer.spatialCount;
  const SC = colIndexer.spatialCount;
  const MB = baseList.length;

  // Flat grid: `bulk[(sr * SC + sc) * MB + mIdx]`
  const bulk: (CellAgg | undefined)[] =
    !hasPageFormulas && SR > 0 && SC > 0 && MB > 0 ? new Array<CellAgg | undefined>(SR * SC * MB) : [];

  if (bulk.length > 0 && index.factCount > 0) {
    const mask = pageState.mask;
    const rowHits: number[] = [];
    const colHits: number[] = [];

    for (let fi = 0; fi < index.factCount; fi++) {
      if (mask[fi] !== 1) continue;
      const rCount = rowIndexer.matchFact(fi, rowHits);
      if (rCount === 0) continue;
      const cCount = colIndexer.matchFact(fi, colHits);
      if (cCount === 0) continue;

      for (let mIdx = 0; mIdx < MB; mIdx++) {
        const mCol = baseCols[mIdx];
        if (!mCol) continue;
        if (mCol.kind === "distinctCount") {
          const vid = mCol.valueIds[fi];
          if (vid === undefined || vid < 0) continue;
          for (let ri = 0; ri < rCount; ri++) {
            const sr = rowHits[ri];
            if (sr === undefined) continue;
            for (let ci = 0; ci < cCount; ci++) {
              const sc = colHits[ci];
              if (sc === undefined) continue;
              const slot = (sr * SC + sc) * MB + mIdx;
              bulk[slot] = addDistinctToAgg(bulk[slot], vid);
            }
          }
        } else {
          const v = mCol.values[fi];
          if (v === undefined || Number.isNaN(v)) continue;
          for (let ri = 0; ri < rCount; ri++) {
            const sr = rowHits[ri];
            if (sr === undefined) continue;
            for (let ci = 0; ci < cCount; ci++) {
              const sc = colHits[ci];
              if (sc === undefined) continue;
              const slot = (sr * SC + sc) * MB + mIdx;
              bulk[slot] = addNumericToAgg(bulk[slot], v);
            }
          }
        }
      }
    }
  }

  // ── 2. Memoized masks when `tuple`/`shift`/`parent` overrides a page filter ─
  const overrideMaskCache = new Map<string, Uint8Array>();

  const effectiveMaskFor = (ctx: CellContext): { id: string; mask: Uint8Array } => {
    const baseMask = ctx.customMask ? ctx.customMask.mask : pageState.mask;
    const baseId = ctx.customMask ? ctx.customMask.id : "P";
    const ov = ctx.overriddenDims;
    if (!ov || ov.size === 0) return { id: baseId, mask: baseMask };

    // Only rebuild if at least one overridden dim actually restricted the page mask
    let affectsPage = false;
    for (const d of ov) {
      if (pageState.byDim.has(d) || (d === TIME_DIM_KEY && pageState.timeFilterMask)) {
        affectsPage = true;
        break;
      }
    }
    if (!affectsPage) return { id: baseId, mask: baseMask };

    const key = `${baseId}|${[...ov].sort().join(",")}`;
    const cached = overrideMaskCache.get(key);
    if (cached) return { id: key, mask: cached };

    // Rebuild page mask excluding overridden dimensions (cubeScope stays enforced by `index`)
    const rebuilt = new Uint8Array(index.factCount);
    rebuilt.fill(1);
    if (pageState.timeFilterMask && !ov.has(TIME_DIM_KEY)) {
      for (let i = 0; i < rebuilt.length; i++) {
        if (pageState.timeFilterMask[i] !== 1) rebuilt[i] = 0;
      }
    }
    for (const [dimKey, pf] of pageState.byDim) {
      if (ov.has(dimKey) || pf.formulaMemberKey) continue;
      for (let i = 0; i < rebuilt.length; i++) {
        if (rebuilt[i] === 1 && pf.mask[i] !== 1) rebuilt[i] = 0;
      }
    }
    if (pageState.v1NoneMask) {
      for (let i = 0; i < rebuilt.length; i++) {
        if (rebuilt[i] === 1 && pageState.v1NoneMask[i] !== 1) rebuilt[i] = 0;
      }
    }
    if (ctx.customMask?.rowMask) {
      const rm = ctx.customMask.rowMask;
      for (let i = 0; i < rebuilt.length; i++) {
        if (rebuilt[i] === 1 && rm[i] !== 1) rebuilt[i] = 0;
      }
    }
    overrideMaskCache.set(key, rebuilt);
    return { id: key, mask: rebuilt };
  };

  // ── 3. On-demand inverted-index base aggregation (`O(min_bucket_size)`) ───
  let tupleLookups = 0;
  const chargeLookup = (): void => {
    tupleLookups++;
    if (tupleLookups > maxTupleLookups) {
      throw new MdxQueryError(
        `Berechnungslimit überschritten (maximal ${maxTupleLookups.toLocaleString("de-DE")} Tupel-Zugriffe).`,
      );
    }
  };

  const evalBaseOnDemand = (ctx: CellContext): number | null => {
    const mDef = cubeMeasure(cube, ctx.measure);
    if (!mDef || index.factCount === 0) return null;

    const { mask } = effectiveMaskFor(ctx);
    const postingLists: Int32Array[] = [];
    const leafFilters: { col: LevelColumn; allowed: Uint8Array }[] = [];

    for (const b of ctx.bindings.values()) {
      if (b.kind === "empty") return null;
      if (b.kind === "all") continue;
      if (b.kind === "levelMember") {
        const col = index.levels.get(b.level);
        if (!col) return null;
        postingLists.push(postingsOf(col, b.memberId));
      } else if (b.kind === "timeRange") {
        const ids = filterFactsByTimeRange(index, b.from, b.to);
        if (ids.length === 0) return null;
        postingLists.push(ids);
      } else if (b.kind === "leafSet") {
        const col = index.levels.get(b.leafLevel);
        if (!col || b.leafMemberIds.length === 0) return null;
        if (b.leafMemberIds.length === 1) {
          const onlyId = b.leafMemberIds[0];
          if (onlyId === undefined) return null;
          postingLists.push(postingsOf(col, onlyId));
        } else {
          const allowed = new Uint8Array(col.keys.length);
          for (let i = 0; i < b.leafMemberIds.length; i++) {
            const lid = b.leafMemberIds[i];
            if (lid !== undefined && lid >= 0) allowed[lid] = 1;
          }
          leafFilters.push({ col, allowed });
        }
      }
    }

    // Intersect posting lists from smallest to largest
    let candidates: Int32Array | null = null;
    if (postingLists.length > 0) {
      postingLists.sort((a, b) => a.length - b.length);
      const firstList = postingLists[0];
      if (!firstList) return null;
      candidates = firstList;
      for (let i = 1; i < postingLists.length && candidates.length > 0; i++) {
        const nextList = postingLists[i];
        if (nextList) candidates = intersectSorted(candidates, nextList);
      }
      if (candidates.length === 0) return null;
    }

    // Collect final fact indices passing `mask` and `leafFilters`
    const finalFacts: number[] = [];
    if (candidates !== null) {
      for (let i = 0; i < candidates.length; i++) {
        const fi = candidates[i];
        if (fi === undefined || mask[fi] !== 1) continue;
        let ok = true;
        for (let j = 0; j < leafFilters.length; j++) {
          const lf = leafFilters[j];
          if (lf && lf.allowed[lf.col.rowMemberIds[fi] ?? -1] !== 1) {
            ok = false;
            break;
          }
        }
        if (ok) finalFacts.push(fi);
      }
    } else {
      for (let fi = 0; fi < index.factCount; fi++) {
        if (mask[fi] !== 1) continue;
        let ok = true;
        for (let j = 0; j < leafFilters.length; j++) {
          const lf = leafFilters[j];
          if (lf && lf.allowed[lf.col.rowMemberIds[fi] ?? -1] !== 1) {
            ok = false;
            break;
          }
        }
        if (ok) finalFacts.push(fi);
      }
    }

    if (finalFacts.length === 0) return null;
    return aggregateMeasure(index, ctx.measure, finalFacts).value;
  };

  // ── 4. Unified memoized CellContext evaluator ─────────────────────────────
  const memo = new Map<string, number | null>();
  const cumMemo = new Map<string, number | null>();
  // Reverse lookup from spatial context sig -> bulk slot index (so bulk cells stay O(1) inside formulas!)
  const bulkSlotByContext = new Map<string, number>();

  const contextSig = (ctx: CellContext, includeSeries: boolean): string => {
    const { id: maskId } = effectiveMaskFor(ctx);
    const entries: string[] = [];
    for (const [k, b] of ctx.bindings) {
      entries.push(bindingSig(k, b));
    }
    entries.sort();
    const sPart = includeSeries && ctx.series ? `@${ctx.series.seriesKey}#${ctx.series.pos}` : "";
    return `${maskId}|${ctx.measure}|${entries.join("&")}${sPart}`;
  };

  const spatialSigForBindings = (bindings: ReadonlyMap<string, ContextBinding>): string => {
    const entries: string[] = [];
    for (const [k, b] of bindings) {
      entries.push(bindingSig(k, b));
    }
    entries.sort();
    return entries.join("&");
  };

  const buildContext = (
    rowTuple: AxisTuple | null,
    colTuple: AxisTuple | null,
    measureKey: string,
    customMask?: CustomMaskSpec,
    series?: SeriesContext,
  ): CellContext => {
    const bindings = new Map<string, ContextBinding>();
    // Page formula members sit underneath axis bindings
    for (const pf of pageState.pageFormulas) {
      bindings.set(pf.dim, {
        kind: "calcFormula",
        dim: pf.dim,
        hierarchy: pf.hierarchy,
        level: pf.level,
        key: pf.key,
        priority: "page",
      });
    }
    if (rowTuple) {
      for (const m of rowTuple.members) {
        if (m.kind === "measure") continue;
        bindings.set(bindingKeyOf(m), axisMemberToBinding(index, m, "row"));
      }
    }
    if (colTuple) {
      for (const m of colTuple.members) {
        if (m.kind === "measure") continue;
        bindings.set(bindingKeyOf(m), axisMemberToBinding(index, m, "col"));
      }
    }
    return {
      measure: measureKey,
      bindings,
      ...(customMask ? { customMask } : {}),
      ...(series ? { series } : {}),
    };
  };

  // Register spatial bulk slot lookup for all regular `(row, col)` pairs
  if (bulk.length > 0) {
    const rowBindMaps: (ReadonlyMap<string, ContextBinding> | null)[] = rowTuples.map((rt, ri) => {
      if ((rowIndexer.tupleToSpatial[ri] ?? -1) < 0) return null;
      const m = new Map<string, ContextBinding>();
      for (const mem of rt.members) {
        if (mem.kind !== "measure") m.set(bindingKeyOf(mem), axisMemberToBinding(index, mem, "row"));
      }
      return m;
    });
    const colBindMaps: (ReadonlyMap<string, ContextBinding> | null)[] = colTuples.map((ct, ci) => {
      if ((colIndexer.tupleToSpatial[ci] ?? -1) < 0) return null;
      const m = new Map<string, ContextBinding>();
      for (const mem of ct.members) {
        if (mem.kind !== "measure") m.set(bindingKeyOf(mem), axisMemberToBinding(index, mem, "col"));
      }
      return m;
    });
    // Cache unique (sr, sc) bindings -> bulk slot index
    const registered = new Uint8Array(SR * SC);
    for (let ri = 0; ri < rowTuples.length; ri++) {
      const sr = rowIndexer.tupleToSpatial[ri] ?? -1;
      const rb = rowBindMaps[ri];
      if (sr < 0 || !rb) continue;
      for (let ci = 0; ci < colTuples.length; ci++) {
        const sc = colIndexer.tupleToSpatial[ci] ?? -1;
        const cb = colBindMaps[ci];
        if (sc < 0 || !cb) continue;
        const cellIdx = sr * SC + sc;
        if (registered[cellIdx] === 1) continue;
        registered[cellIdx] = 1;
        const merged = new Map<string, ContextBinding>(rb);
        for (const [k, b] of cb) merged.set(k, b);
        bulkSlotByContext.set(spatialSigForBindings(merged), cellIdx);
      }
    }
  }

  /** Resolves a member reference (regular, aggregate cm, or formula cm) inside a dimension for `evalMemberExpr` or `tuple()`. */
  const resolveBindingForMemberKey = (
    dimKey: string,
    hierarchyKey: string,
    preferredLevel: string | undefined,
    memberKey: string,
    priority: "col" | "row" | "page",
  ): ContextBinding => {
    const compiled = calcMembers.get(dimKey);
    const ld = logicalDimension(cube, dimKey);
    const hier = ld ? (hierarchyOf(ld, hierarchyKey) ?? ld.hierarchies[0]) : undefined;
    const defaultLevel = preferredLevel ?? hier?.levels[0]?.key ?? dimKey;

    if (compiled?.exprs.has(memberKey)) {
      return {
        kind: "calcFormula",
        dim: dimKey,
        hierarchy: hierarchyKey,
        level: defaultLevel,
        key: memberKey,
        priority,
      };
    }
    const aggLeaves = compiled?.aggregates.get(memberKey);
    if (aggLeaves) {
      const col = index.levels.get(defaultLevel);
      if (!col) return { kind: "empty", dim: dimKey, hierarchy: hierarchyKey, key: memberKey };
      const ids: number[] = [];
      for (const leaf of aggLeaves) {
        const id = col.keyToId.get(leaf);
        if (id !== undefined && !(query.compat === "v1" && id === col.noneId)) ids.push(id);
      }
      ids.sort((a, b) => a - b);
      if (ids.length === 0) return { kind: "empty", dim: dimKey, hierarchy: hierarchyKey, key: memberKey };
      return {
        kind: "leafSet",
        dim: dimKey,
        hierarchy: hierarchyKey,
        level: defaultLevel,
        key: memberKey,
        leafLevel: col.levelKey,
        leafMemberIds: Int32Array.from(ids),
      };
    }

    // Try preferred level first, then hierarchy levels coarsest -> finest
    if (preferredLevel) {
      const col = index.levels.get(preferredLevel);
      const mid = col?.keyToId.get(memberKey);
      if (col && mid !== undefined) {
        return {
          kind: "levelMember",
          dim: dimKey,
          hierarchy: hierarchyKey,
          level: preferredLevel,
          key: memberKey,
          memberId: mid,
        };
      }
    }
    if (hier) {
      for (const l of hier.levels) {
        const col = index.levels.get(l.key);
        const mid = col?.keyToId.get(memberKey);
        if (col && mid !== undefined) {
          return {
            kind: "levelMember",
            dim: dimKey,
            hierarchy: hierarchyKey,
            level: l.key,
            key: memberKey,
            memberId: mid,
          };
        }
      }
    }
    if (ld) {
      for (const h of ld.hierarchies) {
        for (const l of h.levels) {
          const col = index.levels.get(l.key);
          const mid = col?.keyToId.get(memberKey);
          if (col && mid !== undefined) {
            return {
              kind: "levelMember",
              dim: dimKey,
              hierarchy: h.key,
              level: l.key,
              key: memberKey,
              memberId: mid,
            };
          }
        }
      }
    }
    return { kind: "empty", dim: dimKey, hierarchy: hierarchyKey, key: memberKey };
  };

  /** Picks the highest-priority `calcFormula` binding in `ctx.bindings` (col -> row -> page, matching v1 order). */
  const findFormulaBinding = (
    bindings: ReadonlyMap<string, ContextBinding>,
  ): { mapKey: string; binding: Extract<ContextBinding, { kind: "calcFormula" }> } | null => {
    for (const prio of ["col", "row", "page"] as const) {
      for (const [k, b] of bindings) {
        if (b.kind === "calcFormula" && b.priority === prio) {
          return { mapKey: k, binding: b };
        }
      }
    }
    return null;
  };

  const isSumBaseMeasure = (mk: string): boolean => {
    if (calc.has(mk)) return false;
    return cubeMeasure(cube, mk)?.aggregate === "sum";
  };

  /** True when an expression node resolves directly to a `sum` base measure (for `tuple(eingang, ...)` 0 coercion). */
  const isSumBaseExpr = (node: ExprNode): boolean => {
    return node.type === "ref" && isSumBaseMeasure(node.key);
  };

  /** Evaluates an arbitrary `ExprNode` in `ctx` with proper `sawNonNull` / `coercedNullSum` tracking. */
  const evalExprNodeIn = (node: ExprNode, ctx: CellContext, outerRaw = false): number | null => {
    type CoercionFrame = { sawNonNull: boolean; coercedNullSum: boolean };
    const rootFrame: CoercionFrame = { sawNonNull: false, coercedNullSum: false };
    const frames: CoercionFrame[] = [rootFrame];
    const topFrame = (): CoercionFrame => frames[frames.length - 1] ?? rootFrame;

    const resolveMeasure = (refKey: string, raw = false): number | null => {
      const r = evalContext({ ...ctx, measure: refKey });
      if (r !== null) {
        topFrame().sawNonNull = true;
        return r;
      }
      if (!raw && isSumBaseMeasure(refKey)) {
        topFrame().coercedNullSum = true;
        return 0;
      }
      return null;
    };

    const hooks: ExprEvalHooks = {
      inCondition: <T>(fn: () => T): T => {
        frames.push({ sawNonNull: false, coercedNullSum: false });
        try {
          return fn();
        } finally {
          frames.pop();
        }
      },

      evalTuple: (subExpr: ExprNode, overrides: readonly TupleOverride[], raw: boolean): number | null => {
        chargeLookup();
        const nextBindings = new Map<string, ContextBinding>(ctx.bindings);
        const nextOverridden = new Set<string>(ctx.overriddenDims);

        for (const ov of overrides) {
          nextOverridden.add(ov.dim);
          // Remove existing binding(s) belonging to this logical dimension (or specific level)
          for (const [k, b] of [...nextBindings.entries()]) {
            if (ov.level ? (b.dim === ov.dim && (b.kind === "all" || ("level" in b && b.level === ov.level) || k === ov.dim)) : b.dim === ov.dim) {
              nextBindings.delete(k);
            }
          }
          const ld = logicalDimension(cube, ov.dim);
          const hierKey = ov.hierarchy ?? query.dimensions[ov.dim]?.hierarchy ?? ld?.defaultHierarchy ?? "default";
          if (ov.all) {
            nextBindings.set(ov.dim, { kind: "all", dim: ov.dim, hierarchy: hierKey });
          } else if (ov.member !== undefined) {
            const bound = resolveBindingForMemberKey(ov.dim, hierKey, ov.level, ov.member, "row");
            nextBindings.set(ov.level ?? ov.dim, bound);
          }
        }

        const subCtx: CellContext = {
          ...ctx,
          bindings: nextBindings,
          overriddenDims: nextOverridden,
        };
        const r =
          subExpr.type === "ref"
            ? evalContext({ ...subCtx, measure: subExpr.key })
            : evalExprNodeIn(subExpr, subCtx, raw);
        if (r !== null) {
          topFrame().sawNonNull = true;
          return r;
        }
        if (!raw && isSumBaseExpr(subExpr)) {
          topFrame().coercedNullSum = true;
          return 0;
        }
        return null;
      },

      evalShift: (subExpr: ExprNode, unit: ShiftUnitLevel | undefined, offset: number): number | null => {
        chargeLookup();
        // Find the active Time binding in `ctx.bindings` (prefer finest level if multiple)
        let timeMapKey: string | undefined;
        let timeBinding: ContextBinding | undefined;
        for (const [k, b] of ctx.bindings) {
          if (b.dim === TIME_DIM_KEY) {
            timeMapKey = k;
            timeBinding = b;
          }
        }
        if (!timeBinding || !timeMapKey || timeBinding.kind !== "levelMember") {
          return null;
        }
        const shiftedKey =
          unit === undefined
            ? shiftTimeMember(timeBinding.level, timeBinding.key, offset)
            : shiftTimeMemberByUnit(timeBinding.level, timeBinding.key, unit, offset);
        if (shiftedKey === null) return null;

        const col = index.levels.get(timeBinding.level);
        const mid = col?.keyToId.get(shiftedKey);
        if (!col || mid === undefined) return null;

        const nextBindings = new Map<string, ContextBinding>(ctx.bindings);
        nextBindings.set(timeMapKey, {
          kind: "levelMember",
          dim: TIME_DIM_KEY,
          hierarchy: timeBinding.hierarchy,
          level: timeBinding.level,
          key: shiftedKey,
          memberId: mid,
        });
        const nextOverridden = new Set<string>(ctx.overriddenDims);
        nextOverridden.add(TIME_DIM_KEY);

        const shiftCtx: CellContext = { ...ctx, bindings: nextBindings, overriddenDims: nextOverridden };
        const r =
          subExpr.type === "ref"
            ? evalContext({ ...shiftCtx, measure: subExpr.key })
            : evalExprNodeIn(subExpr, shiftCtx, false);
        if (r !== null) topFrame().sawNonNull = true;
        return r;
      },

      evalParent: (subExpr: ExprNode, targetDim: string, raw: boolean): number | null => {
        chargeLookup();
        let targetMapKey: string | undefined;
        let cur: ContextBinding | undefined;
        for (const [k, b] of ctx.bindings) {
          if (b.dim === targetDim) {
            targetMapKey = k;
            cur = b;
            break;
          }
        }
        const nextBindings = new Map<string, ContextBinding>(ctx.bindings);
        const nextOverridden = new Set<string>(ctx.overriddenDims);
        nextOverridden.add(targetDim);

        if (cur && targetMapKey && cur.kind !== "all") {
          const tree = hierarchyTree(index, cur.dim, cur.hierarchy);
          let node = cur.kind !== "empty" && cur.kind !== "timeRange" && "path" in cur && cur.path
            ? tree?.byPath.get(cur.path)
            : undefined;
          if (!node && cur.kind === "levelMember") {
            node = tree?.byLevelMember.get(cur.level)?.get(cur.key)?.[0];
          }
          if (!node || node.depth <= 1) {
            nextBindings.set(targetMapKey, { kind: "all", dim: cur.dim, hierarchy: cur.hierarchy });
          } else {
            const slash = node.path.lastIndexOf("/");
            const parentPath = slash > 0 ? node.path.slice(0, slash) : ALL_MEMBER_KEY;
            const parentNode = tree?.byPath.get(parentPath);
            if (!parentNode || parentNode.key === ALL_MEMBER_KEY) {
              nextBindings.set(targetMapKey, { kind: "all", dim: cur.dim, hierarchy: cur.hierarchy });
            } else {
              nextBindings.set(targetMapKey, {
                kind: "levelMember",
                dim: cur.dim,
                hierarchy: cur.hierarchy,
                level: parentNode.levelKey,
                key: parentNode.key,
                memberId: parentNode.memberId,
                path: parentNode.path,
              });
            }
          }
        }

        const parentCtx: CellContext = { ...ctx, bindings: nextBindings, overriddenDims: nextOverridden };
        const r =
          subExpr.type === "ref"
            ? evalContext({ ...parentCtx, measure: subExpr.key })
            : evalExprNodeIn(subExpr, parentCtx, raw);
        if (r !== null) {
          topFrame().sawNonNull = true;
          return r;
        }
        if (!raw && isSumBaseExpr(subExpr)) {
          topFrame().coercedNullSum = true;
          return 0;
        }
        return null;
      },

      evalCumulative: (subExpr: ExprNode, raw: boolean): number | null => {
        const s = ctx.series;
        if (!s) return null;
        const sig = exprSignature(subExpr);
        const { id: maskId } = effectiveMaskFor(ctx);
        const ovSig = ctx.overriddenDims && ctx.overriddenDims.size > 0
          ? [...ctx.overriddenDims]
              .sort()
              .map((d) => {
                const entries: string[] = [];
                for (const [k, b] of ctx.bindings) {
                  if (b.dim === d) entries.push(bindingSig(k, b));
                }
                return entries.sort().join(",");
              })
              .join(";")
          : "";
        const seriesStepCtx = (pos: number): CellContext => {
          const base = s.contextAt(pos);
          if (!ctx.overriddenDims && !ctx.customMask) return base;
          const mergedBindings = new Map<string, ContextBinding>(base.bindings);
          if (ctx.overriddenDims) {
            for (const [k, b] of ctx.bindings) {
              if (ctx.overriddenDims.has(b.dim)) mergedBindings.set(k, b);
            }
          }
          return {
            ...base,
            bindings: mergedBindings,
            ...(ctx.overriddenDims ? { overriddenDims: ctx.overriddenDims } : {}),
            ...(ctx.customMask ? { customMask: ctx.customMask } : {}),
          };
        };
        const evalAt = (pos: number): number | null => {
          const mk = `${maskId}|${ovSig}|${s.seriesKey}|${sig}|${pos}`;
          if (cumMemo.has(mk)) return cumMemo.get(mk) ?? null;
          const prev = pos > 0 ? evalAt(pos - 1) : null;
          const pCtx = seriesStepCtx(pos);
          const curVal =
            subExpr.type === "ref"
              ? evalContext({ ...pCtx, measure: subExpr.key })
              : evalExprNodeIn(subExpr, pCtx, false);
          const out = curVal === null ? prev : (prev ?? 0) + curVal;
          cumMemo.set(mk, out);
          return out;
        };
        const r = evalAt(s.pos);
        if (r !== null) {
          topFrame().sawNonNull = true;
          return r;
        }
        if (!raw && isSumBaseExpr(subExpr)) {
          topFrame().coercedNullSum = true;
          return 0;
        }
        return null;
      },

      evalMovingAvg: (subExpr: ExprNode, windowSize: number): number | null => {
        const s = ctx.series;
        if (!s) return null;
        const start = Math.max(0, s.pos - windowSize + 1);
        let sum = 0;
        let count = 0;
        for (let p = start; p <= s.pos; p++) {
          const base = s.contextAt(p);
          let pCtx = base;
          if (ctx.overriddenDims || ctx.customMask) {
            const mergedBindings = new Map<string, ContextBinding>(base.bindings);
            if (ctx.overriddenDims) {
              for (const [k, b] of ctx.bindings) {
                if (ctx.overriddenDims.has(b.dim)) mergedBindings.set(k, b);
              }
            }
            pCtx = {
              ...base,
              bindings: mergedBindings,
              ...(ctx.overriddenDims ? { overriddenDims: ctx.overriddenDims } : {}),
              ...(ctx.customMask ? { customMask: ctx.customMask } : {}),
            };
          }
          const v =
            subExpr.type === "ref"
              ? evalContext({ ...pCtx, measure: subExpr.key })
              : evalExprNodeIn(subExpr, pCtx, false);
          if (v !== null && Number.isFinite(v)) {
            sum += v;
            count++;
          }
        }
        if (count === 0) return null;
        topFrame().sawNonNull = true;
        const out = sum / count;
        return out === 0 ? 0 : out;
      },
    };

    const res = evalCalcExpr(node, resolveMeasure, outerRaw, hooks);
    const frame = topFrame();
    if (res === null || !Number.isFinite(res)) return null;
    if (frame.coercedNullSum && !frame.sawNonNull) return null;
    return res === 0 ? 0 : res;
  };

  const evalContext = (ctx: CellContext): number | null => {
    const formulaHit = findFormulaBinding(ctx.bindings);
    const calcNode = calc.get(ctx.measure);
    const usesSeries = Boolean(calcNode && exprUsesSeries(calcNode));
    const sig = contextSig(ctx, usesSeries);
    if (memo.has(sig)) return memo.get(sig) ?? null;
    // Guard against unexpected recursion
    memo.set(sig, null);

    let result: number | null;

    if (formulaHit) {
      // Evaluate formula calculated member (column -> row -> page)
      const { mapKey, binding } = formulaHit;
      const compiled = calcMembers.get(binding.dim);
      const expr = compiled?.exprs.get(binding.key);
      if (!expr) {
        result = null;
      } else {
        const isSum = isSumBaseMeasure(ctx.measure);
        let sawNonNull = false;
        let coerced = false;
        const r = evalMemberExpr(
          expr,
          (refKey, raw) => {
            chargeLookup();
            const nextBindings = new Map<string, ContextBinding>(ctx.bindings);
            nextBindings.set(
              mapKey,
              resolveBindingForMemberKey(binding.dim, binding.hierarchy, binding.level, refKey, binding.priority),
            );
            const v = evalContext({ ...ctx, bindings: nextBindings });
            if (v !== null) {
              sawNonNull = true;
              return v;
            }
            if (!raw && isSum) {
              coerced = true;
              return 0;
            }
            return null;
          },
          (raw) => {
            chargeLookup();
            const nextBindings = new Map<string, ContextBinding>(ctx.bindings);
            nextBindings.set(mapKey, { kind: "all", dim: binding.dim, hierarchy: binding.hierarchy });
            // In v1 compat, `[ALL]` on a dimension aggregates over `v1RegularMask` when no custom mask is set
            const allCtx: CellContext =
              query.compat === "v1" && !ctx.customMask
                ? { ...ctx, bindings: nextBindings, customMask: { id: "V1REG", mask: pageState.v1RegularMask } }
                : { ...ctx, bindings: nextBindings };
            const v = evalContext(allCtx);
            if (v !== null) {
              sawNonNull = true;
              return v;
            }
            if (!raw && isSum) {
              coerced = true;
              return 0;
            }
            return null;
          },
        );
        result = r === null || !Number.isFinite(r) || (coerced && !sawNonNull) ? null : r === 0 ? 0 : r;
      }
    } else if (calcNode) {
      result = evalExprNodeIn(calcNode, ctx, false);
    } else {
      // Base measure: try O(1) bulk grid first when on default page mask without overrides
      let hitBulk = false;
      let bulkVal: number | null = null;
      if (bulk.length > 0 && !ctx.customMask && (!ctx.overriddenDims || ctx.overriddenDims.size === 0)) {
        const mIdx = baseIdxMap.get(ctx.measure);
        if (mIdx !== undefined) {
          const slot = bulkSlotByContext.get(spatialSigForBindings(ctx.bindings));
          if (slot !== undefined) {
            hitBulk = true;
            const mDef = cubeMeasure(cube, ctx.measure);
            bulkVal = mDef ? readAggValue(bulk[slot * MB + mIdx], mDef) : null;
          }
        }
      }
      result = hitBulk ? bulkVal : evalBaseOnDemand(ctx);
    }

    const out = result === null || !Number.isFinite(result) ? null : result === 0 ? 0 : result;
    memo.set(sig, out);
    return out;
  };

  const evalCell = (rowIdx: number, colIdx: number, measureKey: string, series?: SeriesContext): number | null => {
    const rt = rowTuples[rowIdx];
    const ct = colTuples[colIdx];
    if (!rt || !ct) return null;

    // Fast path: base measure, non-formula regular cell, no page formulas -> direct O(1) bulk read
    if (!calc.has(measureKey) && !hasPageFormulas && !rt.hasFormulaMember && !ct.hasFormulaMember) {
      const sr = rowIndexer.tupleToSpatial[rowIdx] ?? -1;
      const sc = colIndexer.tupleToSpatial[colIdx] ?? -1;
      const mIdx = baseIdxMap.get(measureKey);
      if (sr >= 0 && sc >= 0 && mIdx !== undefined && bulk.length > 0) {
        const mDef = cubeMeasure(cube, measureKey);
        return mDef ? readAggValue(bulk[(sr * SC + sc) * MB + mIdx], mDef) : null;
      }
    }

    return evalContext(buildContext(rt, ct, measureKey, undefined, series));
  };

  const evalAtRow = (
    rowTuple: AxisTuple | null,
    colTuple: AxisTuple | null,
    measureKey: string,
    customMask?: CustomMaskSpec,
    series?: SeriesContext,
  ): number | null => {
    return evalContext(buildContext(rowTuple, colTuple, measureKey, customMask, series));
  };

  const evalTimeAgo = (
    rowTuple: AxisTuple,
    colTuple: AxisTuple | null,
    measureKey: string,
    unit: ShiftUnitLevel,
    offset: number,
  ): number | null => {
    const ctx = buildContext(rowTuple, colTuple, measureKey);
    let timeMapKey: string | undefined;
    let timeBinding: ContextBinding | undefined;
    for (const [k, b] of ctx.bindings) {
      if (b.dim === TIME_DIM_KEY) {
        timeMapKey = k;
        timeBinding = b;
      }
    }
    if (!timeBinding || !timeMapKey || timeBinding.kind !== "levelMember") return null;
    const shiftedKey = shiftTimeMemberByUnit(timeBinding.level, timeBinding.key, unit, offset);
    if (shiftedKey === null) return null;
    const col = index.levels.get(timeBinding.level);
    const mid = col?.keyToId.get(shiftedKey);
    if (!col || mid === undefined) return null;

    chargeLookup();
    const nextBindings = new Map<string, ContextBinding>(ctx.bindings);
    nextBindings.set(timeMapKey, {
      kind: "levelMember",
      dim: TIME_DIM_KEY,
      hierarchy: timeBinding.hierarchy,
      level: timeBinding.level,
      key: shiftedKey,
      memberId: mid,
    });
    const nextOverridden = new Set<string>([TIME_DIM_KEY]);
    return evalContext({ ...ctx, bindings: nextBindings, overriddenDims: nextOverridden });
  };

  return {
    evalCell,
    evalAtRow,
    evalContext,
    evalTimeAgo,
    buildContext,
    getTupleLookupCount: () => tupleLookups,
  };
}
