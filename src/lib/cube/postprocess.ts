/**
 * Stages 5b, 6, 7 & 8 of the v2 OLAP engine pipeline:
 *   - Stage 5b: Label text filters (`matches`/`notMatches`) & measure row filters
 *   - Stage 6: `Hide empty` (rows / columns after formula evaluation)
 *   - Stage 7: `Top / Bottom N` (+ deduplicated `"All others"`), `Order`, `Limit`,
 *     `Add calculated` (`pctOfTotal`, `cumulative`, `prev*`, `monthAgo*`, `yearAgo*`,
 *     `statAvg`, `statMedian`, `statMin`, `statMax`, `linearTrend`, `emptyAsZero`)
 *   - Stage 8: Deduplicated `Totals` (row, column & grand total with full formula
 *     re-evaluation) + conditional `cellFormats` (first match wins, theme tokens only)
 *
 * Complexity:
 *   - Cell grid evaluation: O(|R| * |C|) (O(1) per regular bulk cell; memoized for formulas).
 *   - Row filters / Hide empty / Top N / Sort / Calcs / Cell formats: O(|R| * |C| + |R| log |R|).
 *   - Deduplicated Totals & "All others" union masks: O(N_masked * D) (single scan over facts).
 *
 * Preserves exact v1 step ordering when `query.compat === "v1"` (Golden Master parity).
 *
 * PURE module: no `fs`, no `next/*`, importable from client, server and scripts.
 */

import { AXIS_SEP, type AxisMember, type AxisTuple, type CubeResultField, type ResolvedAxes } from "./axes";
import { type CellEvaluator, type CustomMaskSpec, type SeriesContext } from "./eval-cell";
import type {
  GridAxes,
  GridReader,
  OthersEvalSpec,
  RowMeasureScope,
  TotalsEvalSpec,
} from "./exec/types";
import { calcRefs, exprUsesSeries, type ExprNode } from "./expr";
import type { CubeIndex, LevelColumn } from "./fact-index";
import {
  calcKey,
  CUBE_LIMITS,
  type CalcFnV2,
  type CellFormatRule,
  type CubeQueryV2,
  type FormatTone,
} from "./query";
import {
  cubeDimension,
  cubeMeasure,
  hierarchyOf,
  logicalDimension,
  MEASURES_DIM,
  type CubeDef,
  type CubeMeasure,
  type MeasureFormatKind,
} from "./schema";

export type { CubeResultField };

/** Evaluated conditional cell style (theme tokens only — never hex values). */
export interface CellFormatStyle {
  tone: FormatTone;
  /** Normalized heatmap intensity in `[0, 1]` (present only for `heatmap` rules). */
  intensity?: number;
  lowTone?: FormatTone;
  highTone?: FormatTone;
}

export interface CubeResultColumn {
  /** Measure key of this column; for a calc column `${of}~${fn}` (`calcKey`). Empty when Measures sits on rows. */
  measure: string;
  /** Member of the column dimension (cross table), if any. */
  member?: string;
  /** Full label; in a cross table with several columns per member "member · measure". */
  label: string;
  decimals: number;
  unit?: string;
  /** Set on calc columns ("% of total", cumulative, previous period, statistical, trend …). */
  calc?: CalcFnV2;
  /** Base measure key of a calc column. */
  of?: string;
  /** Label of the measure / calc column without the member (for multi-level headers). */
  measureLabel: string;
  /** Label of the column member (cross table). */
  memberLabel?: string;
  /** True when `member` is a calculated dimension member (not part of raw totals). */
  calculatedMember?: true;
  /** v2: Optional measure formatting preset (e.g. `"durationHm"`, `"date"`). */
  format?: MeasureFormatKind;
  /** v2: Full column coordinate keys (parallel to `columnFields`). */
  coord?: string[];
  /** v2: Full column coordinate display labels (parallel to `columnFields`). */
  coordLabels?: string[];
  /** v2: Hierarchy depth per column dimension (parallel to `coord`). */
  coordDepths?: number[];
  /** v2: Unique hierarchy path per column dimension (parallel to `coord`). */
  coordPaths?: string[];
  /** v2: Expandable flags per column dimension (parallel to `coord`). */
  coordExpandable?: boolean[];
  /** v2: Expanded flags per column dimension (parallel to `coord`). */
  coordExpanded?: boolean[];
  /** v2: Hierarchy depth of the innermost non-Measure column member. */
  depth?: number;
  /** v2: Hierarchy path of the innermost non-Measure column member. */
  path?: string;
  expandable?: boolean;
  expanded?: boolean;
}

export interface CubeResultRow {
  key: string;
  /** One raw member key per row dimension (labels may differ from keys). */
  keys: string[];
  /** All row dimension labels joined, e.g. "VPS · < 24 h". */
  label: string;
  /** One label per row dimension. */
  labels: string[];
  /** One value per column; null = no facts contributed. */
  values: (number | null)[];
  /** Total over all column members, one value per selected measure (or 1 value when Measures sits on rows). */
  total?: (number | null)[];
  /** True when at least one row member is a calculated member or `"All others"`. */
  calculated?: true;
  /** v2: Measure unit of this row when `measuresAxis === "rows"`. */
  unit?: string;
  /** v2: Measure decimals of this row when `measuresAxis === "rows"`. */
  decimals?: number;
  /** v2: Measure format preset of this row when `measuresAxis === "rows"`. */
  format?: MeasureFormatKind;
  /** v2: Hierarchy depth per row dimension member (for indentation). */
  depths?: number[];
  /** v2: Unique hierarchy paths per row dimension member (for inline +/-). */
  paths?: string[];
  expandable?: boolean[];
  expanded?: boolean[];
  /** v2: True on the synthetic `"All others"` row generated by Top/Bottom N with `others: true`. */
  isOthers?: true;
  /** v2: Evaluated conditional cell formatting per column (present only when `query.cellFormats` is set). */
  cellFormats?: (CellFormatStyle | null)[];
}

export interface CubeResult {
  cubeId: string;
  cubeLabel: string;
  columns: string[];
  columnMeta: CubeResultColumn[];
  rowFields: CubeResultField[];
  columnField?: CubeResultField;
  /** v2: All column fields (0..4, parallel to `columnMeta[i].coord`). */
  columnFields?: CubeResultField[];
  /** v2: Axis holding `Measures` (`"columns" | "rows" | "pages"`). */
  measuresAxis?: "columns" | "rows" | "pages";
  rows: CubeResultRow[];
  totals: (number | null)[];
  grandTotal?: (number | null)[];
  show: { totalRow: boolean; totalColumn: boolean };
  hiddenRows: number;
  hiddenColumns?: number;
}

export const OTHERS_ROW_KEY = "__OTHERS__";
export const OTHERS_ROW_LABEL = "All others";

function round(v: number, decimals: number): number {
  const f = 10 ** decimals;
  const out = Math.round(v * f) / f;
  return out === 0 ? 0 : out;
}

function rounded(v: number | null | undefined, decimals: number): number | null {
  return v === null || v === undefined || !Number.isFinite(v) ? null : round(v, decimals);
}

function measureDecimals(m: CubeMeasure): number {
  if (m.decimals !== undefined) return m.decimals;
  return m.calculated || m.aggregate === "avg" ? 1 : 0;
}

/** Label, rounding and unit of an "Add calculated" column (`CalcFnV2`). */
function calcColumnMeta(fn: CalcFnV2, m: CubeMeasure): { label: string; decimals: number; unit?: string } {
  const baseDec = measureDecimals(m);
  const same = { decimals: baseDec, ...(m.unit ? { unit: m.unit } : {}) };
  const statDec = { decimals: Math.max(1, baseDec), ...(m.unit ? { unit: m.unit } : {}) };
  switch (fn) {
    case "pctOfTotal":
      return { label: `${m.label} %`, decimals: 1, unit: "%" };
    case "cumulative":
      return { label: `Cumulative ${m.label}`, ...same };
    case "prev":
      return { label: `${m.label} Previous Period`, ...same };
    case "prevChange":
      return { label: `${m.label} Previous Period change`, ...same };
    case "prevChangePct":
      return { label: `${m.label} Previous Period change %`, decimals: 1, unit: "%" };
    case "monthAgo":
      return { label: `${m.label} Month ago`, ...same };
    case "monthAgoChange":
      return { label: `${m.label} Month ago change`, ...same };
    case "monthAgoChangePct":
      return { label: `${m.label} Month ago change %`, decimals: 1, unit: "%" };
    case "yearAgo":
      return { label: `${m.label} Year ago`, ...same };
    case "yearAgoChange":
      return { label: `${m.label} Year ago change`, ...same };
    case "yearAgoChangePct":
      return { label: `${m.label} Year ago change %`, decimals: 1, unit: "%" };
    case "statAvg":
      return { label: `Average ${m.label}`, ...statDec };
    case "statMedian":
      return { label: `Median ${m.label}`, ...statDec };
    case "statMin":
      return { label: `Min ${m.label}`, ...same };
    case "statMax":
      return { label: `Max ${m.label}`, ...same };
    case "linearTrend":
      return { label: `Linear trend ${m.label}`, ...statDec };
    case "emptyAsZero":
      return { label: `${m.label} (0)`, ...same };
  }
}

type NumericRowFilter = {
  op: "eq" | "ne" | "gt" | "gte" | "lt" | "lte" | "between";
  value: number;
  value2?: number;
};

function passesNumericFilter(f: NumericRowFilter, v: number): boolean {
  switch (f.op) {
    case "eq":
      return v === f.value;
    case "ne":
      return v !== f.value;
    case "gt":
      return v > f.value;
    case "gte":
      return v >= f.value;
    case "lt":
      return v < f.value;
    case "lte":
      return v <= f.value;
    case "between": {
      const other = f.value2 ?? f.value;
      return v >= Math.min(f.value, other) && v <= Math.max(f.value, other);
    }
  }
}

/**
 * Builds a deduplicated fact bitmask for the union of `tuples` under `baseMask`.
 * Guarantees every fact is counted AT MOST ONCE even when hierarchy parents and
 * children or overlapping aggregate members appear on the same axis.
 *
 * Complexity: O(N_masked * D) where D is the number of non-Measure dimensions on the tuples.
 */
function buildTupleUnionMask(
  index: CubeIndex,
  tuples: readonly AxisTuple[],
  baseMask: Uint8Array,
): Uint8Array {
  const factCount = index.factCount;
  const out = new Uint8Array(factCount);
  if (factCount === 0 || tuples.length === 0) return out;

  const spatialTuples: AxisMember[][] = [];
  for (const t of tuples) {
    if (t.hasFormulaMember) continue;
    const nonM = t.members.filter((m) => m.kind !== "measure");
    if (nonM.length === 0 || nonM.every((m) => m.kind === "all")) {
      // Unconstrained tuple covers all facts in `baseMask`
      return baseMask.slice();
    }
    spatialTuples.push(nonM);
  }
  if (spatialTuples.length === 0) return out;

  const firstTuple = spatialTuples[0];
  if (!firstTuple) return out;
  const D = firstTuple.length;

  // Fast path for D === 1 (single spatial dimension): union all leaf IDs + relative ranges in O(N_masked)
  if (D === 1) {
    const firstLeaf = spatialTuples.find((m) => m[0]?.leafLevel !== undefined)?.[0];
    const col: LevelColumn | undefined = firstLeaf?.leafLevel ? index.levels.get(firstLeaf.leafLevel) : undefined;
    const allowedLeaves = col ? new Uint8Array(col.keys.length) : null;
    const relRanges: { from: string; to: string }[] = [];

    for (const [m] of spatialTuples) {
      if (!m) continue;
      if (m.kind === "relative" && m.timeRange) {
        relRanges.push(m.timeRange);
      } else if (m.leafMemberIds && allowedLeaves) {
        for (let i = 0; i < m.leafMemberIds.length; i++) {
          const lid = m.leafMemberIds[i];
          if (lid !== undefined && lid >= 0 && lid < allowedLeaves.length) allowedLeaves[lid] = 1;
        }
      }
    }

    const rowIds = col?.rowMemberIds;
    for (let fi = 0; fi < factCount; fi++) {
      if (baseMask[fi] !== 1) continue;
      if (allowedLeaves && rowIds) {
        const lid = rowIds[fi] ?? -1;
        if (lid >= 0 && allowedLeaves[lid] === 1) {
          out[fi] = 1;
          continue;
        }
      }
      if (relRanges.length > 0 && index.hasTime) {
        const day = index.uniqueDays[index.rowDayIds[fi] ?? -1];
        if (day) {
          for (let r = 0; r < relRanges.length; r++) {
            const rg = relRanges[r];
            if (rg && day >= rg.from && day <= rg.to) {
              out[fi] = 1;
              break;
            }
          }
        }
      }
    }
    return out;
  }

  // Generic D >= 2 path: index unique member paths per dim, collect valid combo signatures, scan once
  type DimMatcher = {
    col: LevelColumn | undefined;
    byLeaf: number[][];
    allIds: number[];
    rels: { id: number; from: string; to: string }[];
  };

  const pathToId: Map<string, number>[] = Array.from({ length: D }, () => new Map());
  const membersPerDim: AxisMember[][] = Array.from({ length: D }, () => []);
  const validCombos = new Set<string>();

  for (const tuple of spatialTuples) {
    const ids: number[] = new Array<number>(D);
    for (let d = 0; d < D; d++) {
      const m = tuple[d];
      const pMap = pathToId[d];
      const mList = membersPerDim[d];
      if (!m || !pMap || !mList) continue;
      let id = pMap.get(m.path);
      if (id === undefined) {
        id = mList.length;
        pMap.set(m.path, id);
        mList.push(m);
      }
      ids[d] = id;
    }
    validCombos.add(ids.join(":"));
  }

  const matchers: DimMatcher[] = membersPerDim.map((list) => {
    const firstLeaf = list.find((m) => m.leafLevel !== undefined);
    const col = firstLeaf?.leafLevel ? index.levels.get(firstLeaf.leafLevel) : undefined;
    const byLeaf: number[][] = col ? Array.from({ length: col.keys.length }, () => []) : [];
    const allIds: number[] = [];
    const rels: { id: number; from: string; to: string }[] = [];
    list.forEach((m, id) => {
      if (m.kind === "all") allIds.push(id);
      else if (m.kind === "relative" && m.timeRange) rels.push({ id, from: m.timeRange.from, to: m.timeRange.to });
      else if (m.leafMemberIds && col) {
        for (let i = 0; i < m.leafMemberIds.length; i++) {
          const lid = m.leafMemberIds[i];
          if (lid !== undefined && lid >= 0 && lid < byLeaf.length) byLeaf[lid]?.push(id);
        }
      }
    });
    return { col, byLeaf, allIds, rels };
  });

  const perDimHits: number[][] = Array.from({ length: D }, () => []);
  const chosen: number[] = new Array<number>(D);

  const checkMatch = (d: number): boolean => {
    if (d === D) return validCombos.has(chosen.join(":"));
    const arr = perDimHits[d];
    if (!arr) return false;
    for (let i = 0; i < arr.length; i++) {
      const val = arr[i];
      if (val === undefined) continue;
      chosen[d] = val;
      if (checkMatch(d + 1)) return true;
    }
    return false;
  };

  for (let fi = 0; fi < factCount; fi++) {
    if (baseMask[fi] !== 1) continue;
    let possible = true;
    for (let d = 0; d < D; d++) {
      const mp = matchers[d];
      const list = perDimHits[d];
      if (!mp || !list) {
        possible = false;
        break;
      }
      list.length = 0;
      for (let i = 0; i < mp.allIds.length; i++) {
        const aid = mp.allIds[i];
        if (aid !== undefined) list.push(aid);
      }
      if (mp.col) {
        const lid = mp.col.rowMemberIds[fi] ?? -1;
        if (lid >= 0) {
          const hits = mp.byLeaf[lid];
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
      if (list.length === 0) {
        possible = false;
        break;
      }
    }
    if (possible && checkMatch(0)) out[fi] = 1;
  }

  return out;
}

function intersectMasks(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length);
  for (let i = 0; i < a.length; i++) {
    if (a[i] === 1 && b[i] === 1) out[i] = 1;
  }
  return out;
}

/** Internal column descriptor connecting `columnMeta` entries back to `colTuples` and calc bases. */
interface ColPlanItem {
  meta: CubeResultColumn;
  colTupleIdx: number;
  /** Underlying measure key (base or calculated measure) for non-calc columns; `of` measure for calc columns. */
  measureKey: string;
  /** Non-Measure column coordinate keys (used for matching `colCoord` in sort / rowFilters / top / cellFormats). */
  dimCoord: string[];
  calc?: CalcFnV2;
  calcScope?: "visible" | "dimension";
  baseColIdx: number;
  isCalcMember: boolean;
}

function matchesColCoord(dimCoord: readonly string[], targetCoord: readonly string[] | undefined): boolean {
  if (targetCoord === undefined) return true;
  if (targetCoord.length === 0) return true;
  if (dimCoord.length !== targetCoord.length) return false;
  for (let i = 0; i < targetCoord.length; i++) {
    if (dimCoord[i] !== targetCoord[i]) return false;
  }
  return true;
}

/** Evaluates conditional `cellFormats` rules for one column over visible row values (first match wins). */
function evaluateCellFormatsForColumn(
  rules: readonly CellFormatRule[],
  values: readonly (number | null)[],
): (CellFormatStyle | null)[] {
  const nums: { idx: number; v: number }[] = [];
  let minVal = Infinity;
  let maxVal = -Infinity;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v !== null && v !== undefined && Number.isFinite(v)) {
      nums.push({ idx: i, v });
      if (v < minVal) minVal = v;
      if (v > maxVal) maxVal = v;
    }
  }

  // Precompute top/bottom sets for any `topBottom` rules
  const topBottomSets = new Map<CellFormatRule, Set<number>>();
  for (const rule of rules) {
    if (rule.kind !== "topBottom") continue;
    const sorted = [...nums].sort((a, b) => (rule.dir === "top" ? b.v - a.v : a.v - b.v) || a.idx - b.idx);
    topBottomSets.set(rule, new Set(sorted.slice(0, rule.n).map((x) => x.idx)));
  }

  return values.map((v, ri) => {
    if (v === null || v === undefined || !Number.isFinite(v)) return null;
    for (const rule of rules) {
      if (rule.kind === "range") {
        const geMin = rule.min === undefined || v >= rule.min;
        const leMax = rule.max === undefined || v <= rule.max;
        if (geMin && leMax) return { tone: rule.tone };
      } else if (rule.kind === "exact") {
        if (v === rule.value) return { tone: rule.tone };
      } else if (rule.kind === "topBottom") {
        if (topBottomSets.get(rule)?.has(ri)) return { tone: rule.tone };
      } else if (rule.kind === "heatmap") {
        const rawIntensity = maxVal === minVal ? 1 : (v - minVal) / (maxVal - minVal);
        const intensity = Math.max(0, Math.min(1, rawIntensity));
        return {
          tone: intensity >= 0.5 ? rule.highTone : rule.lowTone,
          intensity,
          lowTone: rule.lowTone,
          highTone: rule.highTone,
        };
      }
    }
    return null;
  });
}

/**
 * Adapts the in-memory columnar `CubeIndex` + `CellEvaluator` to the Grid Seam
 * (`GridReader`) with zero copy and byte-identical v1/v2 semantics.
 */
export function createMemoryGridReader(
  index: CubeIndex,
  query: CubeQueryV2,
  axes: ResolvedAxes,
  evaluator: CellEvaluator,
): GridReader {
  const isV1 = query.compat === "v1";
  const { pageState, measuresAxis, rowTuples, colTuples, allRegularColTuples } = axes;
  const hasNonMeasureColDim = query.columns.some((c) => c.dim !== MEASURES_DIM);

  const gridAxes: GridAxes = {
    activeMeasures: pageState.activeMeasures,
    measuresAxis,
    rowFields: axes.rowFields,
    columnFields: axes.columnFields,
    ...(axes.columnField ? { columnField: axes.columnField } : {}),
    rowTuples,
    colTuples,
    allRegularColTuples,
    hiddenColumns: axes.hiddenColumns,
  };

  // Lazily built lookup for formulas using `cumulative()` / `movingAvg()`
  let rowSeriesLookup: Map<string, { rows: number[]; posByRow: Map<number, number> }> | undefined;
  let regColIndices: number[] | undefined;

  const seriesForCell = (ri: number, cti: number, mk: string): SeriesContext | undefined => {
    if (measuresAxis !== "rows" && query.rows.length > 0) {
      if (!rowSeriesLookup) {
        rowSeriesLookup = new Map();
        for (let idx = 0; idx < rowTuples.length; idx++) {
          const r = rowTuples[idx];
          if (!r || r.isSynthetic) continue;
          const gKey = r.members.length > 1 ? r.members.slice(0, -1).map((m) => m.key).join(AXIS_SEP) : "";
          let grp = rowSeriesLookup.get(gKey);
          if (!grp) {
            grp = { rows: [], posByRow: new Map() };
            rowSeriesLookup.set(gKey, grp);
          }
          grp.posByRow.set(idx, grp.rows.length);
          grp.rows.push(idx);
        }
      }
      const rt = rowTuples[ri];
      const ct = colTuples[cti];
      if (!rt || !ct || rt.isSynthetic) return undefined;
      const gKey = rt.members.length > 1 ? rt.members.slice(0, -1).map((m) => m.key).join(AXIS_SEP) : "";
      const grp = rowSeriesLookup.get(gKey);
      const pos = grp?.posByRow.get(ri);
      if (!grp || pos === undefined) return undefined;
      const seriesKey = `R:${gKey}|C:${ct.key}`;
      return {
        seriesKey,
        pos,
        contextAt: (p: number) => {
          const targetRi = grp.rows[p];
          const targetRt = targetRi !== undefined ? (rowTuples[targetRi] ?? null) : null;
          return evaluator.buildContext(targetRt, ct, mk);
        },
      };
    }
    if (measuresAxis === "rows" && colTuples.length > 0) {
      const ct = colTuples[cti];
      const rt = rowTuples[ri];
      if (!ct || !rt || ct.isSynthetic) return undefined;
      if (!regColIndices) {
        regColIndices = colTuples.map((_, idx) => idx).filter((idx) => !colTuples[idx]?.isSynthetic);
      }
      const pos = regColIndices.indexOf(cti);
      if (pos < 0) return undefined;
      const cols = regColIndices;
      return {
        seriesKey: `C:${rt.key}`,
        pos,
        contextAt: (p: number) => {
          const targetCi = cols[p];
          const targetCt = targetCi !== undefined ? (colTuples[targetCi] ?? null) : null;
          return evaluator.buildContext(rt, targetCt, mk);
        },
      };
    }
    return undefined;
  };

  const allOnesMask = (): Uint8Array => {
    const m = new Uint8Array(index.factCount);
    m.fill(1);
    return m;
  };

  // Cached column-union mask across all regular columns (pre-hideEmpty)
  let colTotalMaskSpec: CustomMaskSpec | null | undefined;
  const getAllRegularColSpec = (): CustomMaskSpec | undefined => {
    if (colTotalMaskSpec === undefined) {
      const mask = hasNonMeasureColDim
        ? buildTupleUnionMask(index, allRegularColTuples, isV1 ? pageState.v1RegularMask : pageState.mask)
        : undefined;
      colTotalMaskSpec = mask ? { id: "COLTOT", mask } : null;
    }
    return colTotalMaskSpec ?? undefined;
  };

  // Cached column-union mask across final visible columns (post-hideEmpty)
  let visibleColKey: string | undefined;
  let visibleColMask: Uint8Array | undefined;
  const getVisibleColMask = (colTupleIndices: readonly number[]): Uint8Array | undefined => {
    if (!hasNonMeasureColDim) return undefined;
    const key = isV1 ? "__V1__" : colTupleIndices.join(",");
    if (visibleColKey === key) return visibleColMask;
    visibleColKey = key;
    const tuples = isV1
      ? allRegularColTuples
      : colTupleIndices
          .map((idx) => colTuples[idx])
          .filter((ct): ct is AxisTuple => ct !== undefined && !ct.isSynthetic);
    visibleColMask = buildTupleUnionMask(index, tuples, isV1 ? pageState.v1RegularMask : pageState.mask);
    return visibleColMask;
  };

  return {
    axes: gridAxes,

    evalCell(rowIdx, colTupleIdx, measureKey, useSeries) {
      return evaluator.evalCell(
        rowIdx,
        colTupleIdx,
        measureKey,
        useSeries ? seriesForCell(rowIdx, colTupleIdx, measureKey) : undefined,
      );
    },

    evalTimeAgo(rowIdx, colTupleIdx, measureKey, unit, offset) {
      const rt = rowTuples[rowIdx];
      if (!rt) return null;
      const ct = colTuples[colTupleIdx] ?? null;
      return evaluator.evalTimeAgo(rt, ct, measureKey, unit, offset);
    },

    evalRowMeasure(rowIdx, measureKey, scope: RowMeasureScope) {
      const rArg = query.rows.length > 0 ? (rowTuples[rowIdx] ?? null) : null;
      if (scope.kind === "unbound") {
        return evaluator.evalAtRow(rArg, null, measureKey);
      }
      if (scope.kind === "allRegularCols") {
        return evaluator.evalAtRow(rArg, null, measureKey, getAllRegularColSpec());
      }
      const mask = getVisibleColMask(scope.colTupleIndices);
      const spec = mask ? { id: "RTOT", mask } : undefined;
      return evaluator.evalAtRow(rArg, null, measureKey, spec);
    },

    evalOthers(spec: OthersEvalSpec) {
      const othersTuples = spec.excludedRowIndices
        .map((ri) => rowTuples[ri])
        .filter((t): t is AxisTuple => t !== undefined);
      const othersRowMask = buildTupleUnionMask(index, othersTuples, allOnesMask());
      const othersMask = intersectMasks(othersRowMask, pageState.mask);
      const othersMaskSpec: CustomMaskSpec = { id: "OTHERS", mask: othersMask, rowMask: othersRowMask };

      const cells = spec.columns.map((col) => {
        if (!col) return null;
        const ct = colTuples[col.colTupleIdx] ?? null;
        return evaluator.evalAtRow(null, ct, col.measureKey, othersMaskSpec);
      });

      let totals: (number | null)[] | null = null;
      if (spec.totalMeasures) {
        const visColMask = buildTupleUnionMask(
          index,
          colTuples.filter((ct) => !ct.isSynthetic),
          othersMask,
        );
        const visColSpec: CustomMaskSpec = { id: "OTHERS_COL", mask: visColMask, rowMask: othersRowMask };
        totals = spec.totalMeasures.map((mk) => evaluator.evalAtRow(null, null, mk, visColSpec));
      }
      return { cells, totals };
    },

    evalTotals(spec: TotalsEvalSpec) {
      let totalFactMask: Uint8Array;
      let totalRowScopeMask: Uint8Array | undefined;
      if (spec.isV1) {
        if (!spec.removedRegular) {
          totalFactMask = pageState.v1RegularMask;
        } else if (spec.keptRegularIndices.length > 0 && query.rows.length > 0) {
          const keptTuples = spec.keptRegularIndices
            .map((ri) => rowTuples[ri])
            .filter((t): t is AxisTuple => t !== undefined);
          totalFactMask = buildTupleUnionMask(index, keptTuples, pageState.v1RegularMask);
        } else {
          totalFactMask = new Uint8Array(index.factCount);
        }
      } else {
        const totalRowIndices =
          spec.excludedForOthersIndices.length > 0
            ? [...spec.keptRegularIndices, ...spec.excludedForOthersIndices]
            : spec.keptRegularIndices;
        if (query.rows.length === 0 || spec.measuresAxis === "rows") {
          totalFactMask = pageState.mask;
        } else if (totalRowIndices.length === 0) {
          totalFactMask = new Uint8Array(index.factCount);
          totalRowScopeMask = totalFactMask;
        } else {
          const totalTuples = totalRowIndices
            .map((ri) => rowTuples[ri])
            .filter((t): t is AxisTuple => t !== undefined);
          totalRowScopeMask = buildTupleUnionMask(index, totalTuples, allOnesMask());
          totalFactMask = intersectMasks(totalRowScopeMask, pageState.mask);
        }
      }
      const totalMaskSpec: CustomMaskSpec = totalRowScopeMask
        ? { id: "TOT", mask: totalFactMask, rowMask: totalRowScopeMask }
        : { id: "TOT", mask: totalFactMask };

      const colTotals = spec.colSpecs.map((cs) => {
        if (!cs) return null;
        const ct = colTuples[cs.colTupleIdx] ?? null;
        return evaluator.evalAtRow(null, ct, cs.measureKey, totalMaskSpec);
      });

      let grandTotal: (number | null)[] | undefined;
      if (spec.grandTotalMeasures) {
        const rowTotalColMask = spec.hasNonMeasureColDim ? getVisibleColMask(spec.visibleColTupleIndices) : undefined;
        const grandTotalMask =
          spec.showTotalColumn && rowTotalColMask ? intersectMasks(totalFactMask, rowTotalColMask) : totalFactMask;
        const grandTotalSpec: CustomMaskSpec = totalRowScopeMask
          ? { id: "GTOT", mask: grandTotalMask, rowMask: totalRowScopeMask }
          : { id: "GTOT", mask: grandTotalMask };
        grandTotal = spec.grandTotalMeasures.map((mk) => evaluator.evalAtRow(null, null, mk, grandTotalSpec));
      }

      return { colTotals, grandTotal };
    },
  };
}

/**
 * Shared report-shaping pipeline (Stages 5b–8) over any `GridReader` (Grid Seam, D1a).
 * Operates identically regardless of whether cells came from the in-memory `CubeIndex`
 * or an external columnar executor (ClickHouse).
 */
export function shapeResult(
  cube: CubeDef,
  query: CubeQueryV2,
  reader: GridReader,
  calc: ReadonlyMap<string, ExprNode>,
): CubeResult {
  const isV1 = query.compat === "v1";
  const { activeMeasures, measuresAxis, rowFields, columnFields, columnField, rowTuples, colTuples, hiddenColumns } =
    reader.axes;
  const calcs = query.calcs ?? [];
  const hasNonMeasureColDim = query.columns.some((c) => c.dim !== MEASURES_DIM);
  const showTotalColumn = Boolean(query.totals?.columns && hasNonMeasureColDim);
  const showTotalRow = query.totals?.rows !== false;

  // ── 1. Build column plan (`colPlan`) ──────────────────────────────────────
  const colPlan: ColPlanItem[] = [];
  const perMemberCount = activeMeasures.reduce((n, mk) => n + 1 + calcs.filter((c) => c.of === mk).length, 0);

  if (measuresAxis === "columns") {
    for (let cti = 0; cti < colTuples.length; cti++) {
      const ct = colTuples[cti];
      if (!ct) continue;
      const mm = ct.members.find((m) => m.kind === "measure");
      if (!mm) continue;
      const m = cubeMeasure(cube, mm.key);
      if (!m) continue;
      const dimMembers = ct.members.filter((x) => x.kind !== "measure");
      const dimCoord = dimMembers.map((x) => x.key);
      const dimLabels = dimMembers.map((x) => x.label);
      const innerDim = dimMembers[dimMembers.length - 1];
      const memberStr = dimMembers.length === 1 ? dimMembers[0]?.key : dimMembers.length > 1 ? dimCoord.join(AXIS_SEP) : undefined;
      const memberLabelStr = dimMembers.length > 0 ? dimLabels.join(" · ") : undefined;
      const isCalcMember = ct.isSynthetic;

      const fullLabel = (mLabel: string): string => {
        if (dimMembers.length === 0 || memberLabelStr === undefined) return mLabel;
        if (isV1) return perMemberCount > 1 ? `${memberLabelStr} · ${mLabel}` : memberLabelStr;
        return perMemberCount > 1 || dimMembers.length > 1 ? `${memberLabelStr} · ${mLabel}` : memberLabelStr;
      };

      const baseColIdx = colPlan.length;
      const unit = ct.calcUnit ?? m.unit;
      const decimals = ct.calcDecimals ?? measureDecimals(m);
      const coord = ct.members.map((x) => x.key);
      const coordLabels = ct.members.map((x) => x.label);
      const coordDepths = ct.members.map((x) => x.depth);
      const coordPaths = ct.members.map((x) => x.path);
      const coordExpandable = ct.members.map((x) => x.expandable);
      const coordExpanded = ct.members.map((x) => x.expanded);

      colPlan.push({
        meta: {
          measure: mm.key,
          ...(memberStr !== undefined ? { member: memberStr, memberLabel: memberLabelStr } : {}),
          ...(isCalcMember ? { calculatedMember: true as const } : {}),
          label: fullLabel(m.label),
          decimals,
          ...(unit ? { unit } : {}),
          measureLabel: m.label,
          ...(!isV1
            ? {
                ...(m.formatKind ? { format: m.formatKind } : {}),
                coord,
                coordLabels,
                coordDepths,
                coordPaths,
                coordExpandable,
                coordExpanded,
                ...(innerDim
                  ? {
                      depth: innerDim.depth,
                      path: innerDim.path,
                      expandable: innerDim.expandable,
                      expanded: innerDim.expanded,
                    }
                  : {}),
              }
            : {}),
        },
        colTupleIdx: cti,
        measureKey: mm.key,
        dimCoord,
        baseColIdx,
        isCalcMember,
      });

      for (const c of calcs) {
        if (c.of !== mm.key) continue;
        const cc = calcColumnMeta(c.fn, m);
        const cKey = calcKey(mm.key, c.fn);
        colPlan.push({
          meta: {
            measure: cKey,
            ...(memberStr !== undefined ? { member: memberStr, memberLabel: memberLabelStr } : {}),
            ...(isCalcMember ? { calculatedMember: true as const } : {}),
            label: fullLabel(cc.label),
            decimals: cc.decimals,
            ...(cc.unit ? { unit: cc.unit } : {}),
            calc: c.fn,
            of: mm.key,
            measureLabel: cc.label,
            ...(!isV1
              ? {
                  ...(c.fn === "emptyAsZero" && m.formatKind ? { format: m.formatKind } : {}),
                  coord: ct.members.map((x) => (x.kind === "measure" ? cKey : x.key)),
                  coordLabels: ct.members.map((x) => (x.kind === "measure" ? cc.label : x.label)),
                  coordDepths,
                  coordPaths,
                  coordExpandable,
                  coordExpanded,
                }
              : {}),
          },
          colTupleIdx: cti,
          measureKey: mm.key,
          dimCoord,
          calc: c.fn,
          calcScope: c.scope ?? (isV1 ? (c.fn === "pctOfTotal" ? "visible" : "dimension") : "visible"),
          baseColIdx,
          isCalcMember,
        });
      }
    }
  } else if (measuresAxis === "pages") {
    const mk = activeMeasures[0];
    const m = mk ? cubeMeasure(cube, mk) : undefined;
    if (mk && m) {
      for (let cti = 0; cti < colTuples.length; cti++) {
        const ct = colTuples[cti];
        if (!ct) continue;
        const dimMembers = ct.members;
        const dimCoord = dimMembers.map((x) => x.key);
        const dimLabels = dimMembers.map((x) => x.label);
        const coordDepths = dimMembers.map((x) => x.depth);
        const coordPaths = dimMembers.map((x) => x.path);
        const coordExpandable = dimMembers.map((x) => x.expandable);
        const coordExpanded = dimMembers.map((x) => x.expanded);
        const innerDim = dimMembers[dimMembers.length - 1];
        const memberStr = dimMembers.length === 1 ? dimMembers[0]?.key : dimMembers.length > 1 ? dimCoord.join(AXIS_SEP) : undefined;
        const memberLabelStr = dimMembers.length > 0 ? dimLabels.join(" · ") : undefined;
        const baseColIdx = colPlan.length;

        colPlan.push({
          meta: {
            measure: mk,
            ...(memberStr !== undefined ? { member: memberStr, memberLabel: memberLabelStr } : {}),
            ...(ct.isSynthetic ? { calculatedMember: true as const } : {}),
            label: memberLabelStr ?? m.label,
            decimals: ct.calcDecimals ?? measureDecimals(m),
            ...((ct.calcUnit ?? m.unit) ? { unit: ct.calcUnit ?? m.unit } : {}),
            ...(m.formatKind ? { format: m.formatKind } : {}),
            measureLabel: m.label,
            coord: dimCoord,
            coordLabels: dimLabels,
            coordDepths,
            coordPaths,
            coordExpandable,
            coordExpanded,
            ...(innerDim
              ? {
                  depth: innerDim.depth,
                  path: innerDim.path,
                  expandable: innerDim.expandable,
                  expanded: innerDim.expanded,
                }
              : {}),
          },
          colTupleIdx: cti,
          measureKey: mk,
          dimCoord,
          baseColIdx,
          isCalcMember: ct.isSynthetic,
        });

        for (const c of calcs) {
          if (c.of !== mk) continue;
          const cc = calcColumnMeta(c.fn, m);
          colPlan.push({
            meta: {
              measure: calcKey(mk, c.fn),
              ...(memberStr !== undefined ? { member: memberStr, memberLabel: memberLabelStr } : {}),
              label: memberLabelStr ? `${memberLabelStr} · ${cc.label}` : cc.label,
              decimals: cc.decimals,
              ...(cc.unit ? { unit: cc.unit } : {}),
              ...(c.fn === "emptyAsZero" && m.formatKind ? { format: m.formatKind } : {}),
              calc: c.fn,
              of: mk,
              measureLabel: cc.label,
              coord: dimCoord,
              coordLabels: dimLabels,
              coordDepths,
              coordPaths,
              coordExpandable,
              coordExpanded,
            },
            colTupleIdx: cti,
            measureKey: mk,
            dimCoord,
            calc: c.fn,
            calcScope: c.scope ?? "visible",
            baseColIdx,
            isCalcMember: ct.isSynthetic,
          });
        }
      }
    }
  } else {
    // measuresAxis === "rows": columns are non-Measure tuples (each row carries its own measure)
    for (let cti = 0; cti < colTuples.length; cti++) {
      const ct = colTuples[cti];
      if (!ct) continue;
      const dimMembers = ct.members;
      const dimCoord = dimMembers.map((x) => x.key);
      const dimLabels = dimMembers.map((x) => x.label);
      const coordDepths = dimMembers.map((x) => x.depth);
      const coordPaths = dimMembers.map((x) => x.path);
      const coordExpandable = dimMembers.map((x) => x.expandable);
      const coordExpanded = dimMembers.map((x) => x.expanded);
      const innerDim = dimMembers[dimMembers.length - 1];
      const label = dimLabels.length > 0 ? dimLabels.join(" · ") : "Gesamt";
      const memberStr = dimCoord.length === 1 ? dimCoord[0] : dimCoord.length > 1 ? dimCoord.join(AXIS_SEP) : undefined;
      colPlan.push({
        meta: {
          measure: "",
          ...(memberStr !== undefined ? { member: memberStr, memberLabel: label } : {}),
          ...(ct.isSynthetic ? { calculatedMember: true as const } : {}),
          label,
          decimals: 1,
          measureLabel: label,
          coord: dimCoord,
          coordLabels: dimLabels,
          coordDepths,
          coordPaths,
          coordExpandable,
          coordExpanded,
          ...(innerDim
            ? {
                depth: innerDim.depth,
                path: innerDim.path,
                expandable: innerDim.expandable,
                expanded: innerDim.expanded,
              }
            : {}),
        },
        colTupleIdx: cti,
        measureKey: "",
        dimCoord,
        baseColIdx: colPlan.length,
        isCalcMember: ct.isSynthetic,
      });
    }
  }

  // Helper: active measure of a row when `measuresAxis === "rows"`
  const rowMeasureOf = (rt: AxisTuple): CubeMeasure | undefined => {
    const mm = rt.members.find((m) => m.kind === "measure");
    return mm ? cubeMeasure(cube, mm.key) : undefined;
  };

  // ── 2. Detect whether any active calculated measure uses series functions ─
  const anyUsesSeries = activeMeasures.some((mk) => {
    const visited = new Set<string>();
    const walk = (k: string): boolean => {
      if (visited.has(k)) return false;
      visited.add(k);
      const node = calc.get(k);
      if (!node) return false;
      if (exprUsesSeries(node)) return true;
      return calcRefs(node).some(walk);
    };
    return walk(mk);
  });

  // ── 3. Stage 5b: Label text filters (`target === "label"`, v2 only) ───────
  const rowLabelsText: string[] = rowTuples.map((rt) =>
    query.rows.length > 0 ? rt.members.map((m) => m.label).join(" · ") : "Gesamt",
  );

  let initialKept: number[] = rowTuples.map((_, i) => i);
  const labelFilters = (query.rowFilters ?? []).filter((f) => f.op === "matches" || f.op === "notMatches");
  for (const f of labelFilters) {
    if (!f.pattern) continue;
    const re = new RegExp(f.pattern, "i");
    initialKept = initialKept.filter((ri) => {
      const matched = re.test(rowLabelsText[ri] ?? "");
      return f.op === "matches" ? matched : !matched;
    });
  }

  // ── 4. Stage 5: Evaluate unrounded grid values (`raw[ri][ci]`) ────────────
  const numCols = colPlan.length;
  const raw: (number | null)[][] = Array.from({ length: rowTuples.length }, () =>
    new Array<number | null>(numCols).fill(null),
  );

  for (const ri of initialKept) {
    const rt = rowTuples[ri];
    const rawRow = raw[ri];
    if (!rt || !rawRow) continue;
    const rowM = measuresAxis === "rows" ? rowMeasureOf(rt) : undefined;
    for (let ci = 0; ci < numCols; ci++) {
      const cp = colPlan[ci];
      if (!cp || cp.calc) continue;
      const mk = measuresAxis === "rows" ? (rowM?.key ?? "") : cp.measureKey;
      if (!mk) continue;
      rawRow[ci] = reader.evalCell(ri, cp.colTupleIdx, mk, anyUsesSeries);
    }
  }

  // ── Helper: populate a calc column over an ordered list of row indices ────
  const computeCalcColumn = (ci: number, rowIndices: readonly number[]): void => {
    const cp = colPlan[ci];
    const fn = cp?.calc;
    if (!cp || !fn) return;
    const baseCi = cp.baseColIdx;

    if (fn === "pctOfTotal") {
      let sum = 0;
      for (const ri of rowIndices) {
        if (!rowTuples[ri]?.isSynthetic) sum += raw[ri]?.[baseCi] ?? 0;
      }
      for (const ri of rowIndices) {
        const rawRow = raw[ri];
        if (!rawRow) continue;
        const v = rawRow[baseCi];
        rawRow[ci] = v === null || v === undefined || sum === 0 ? null : (v / sum) * 100;
      }
      return;
    }

    if (fn === "emptyAsZero") {
      for (const ri of rowIndices) {
        const rawRow = raw[ri];
        if (!rawRow) continue;
        const v = rawRow[baseCi];
        rawRow[ci] = v === null || v === undefined ? 0 : v;
      }
      return;
    }

    if (fn === "statAvg" || fn === "statMedian" || fn === "statMin" || fn === "statMax") {
      const vals: number[] = [];
      for (const ri of rowIndices) {
        if (rowTuples[ri]?.isSynthetic) continue;
        const v = raw[ri]?.[baseCi];
        if (v !== null && v !== undefined && Number.isFinite(v)) vals.push(v);
      }
      let stat: number | null = null;
      if (vals.length > 0) {
        if (fn === "statAvg") {
          stat = vals.reduce((a, b) => a + b, 0) / vals.length;
        } else if (fn === "statMin") {
          stat = Math.min(...vals);
        } else if (fn === "statMax") {
          stat = Math.max(...vals);
        } else {
          vals.sort((a, b) => a - b);
          const mid = Math.floor(vals.length / 2);
          const lo = vals[mid - 1];
          const hi = vals[mid];
          stat = vals.length % 2 === 1 ? (hi ?? null) : lo !== undefined && hi !== undefined ? (lo + hi) / 2 : null;
        }
      }
      for (const ri of rowIndices) {
        const rawRow = raw[ri];
        if (rawRow) rawRow[ci] = stat;
      }
      return;
    }

    if (fn === "linearTrend") {
      const pts: { x: number; y: number }[] = [];
      const regPos = new Map<number, number>();
      let xIdx = 0;
      for (const ri of rowIndices) {
        if (rowTuples[ri]?.isSynthetic) continue;
        regPos.set(ri, xIdx);
        const v = raw[ri]?.[baseCi];
        if (v !== null && v !== undefined && Number.isFinite(v)) pts.push({ x: xIdx, y: v });
        xIdx++;
      }
      if (pts.length === 0) {
        for (const ri of rowIndices) {
          const rawRow = raw[ri];
          if (rawRow) rawRow[ci] = null;
        }
        return;
      }
      const firstPt = pts[0];
      if (pts.length === 1 && firstPt) {
        for (const ri of rowIndices) {
          const rawRow = raw[ri];
          if (rawRow) rawRow[ci] = regPos.has(ri) ? firstPt.y : null;
        }
        return;
      }
      const n = pts.length;
      const xBar = pts.reduce((s, p) => s + p.x, 0) / n;
      const yBar = pts.reduce((s, p) => s + p.y, 0) / n;
      let num = 0;
      let den = 0;
      for (const p of pts) {
        num += (p.x - xBar) * (p.y - yBar);
        den += (p.x - xBar) * (p.x - xBar);
      }
      const slope = den === 0 ? 0 : num / den;
      const intercept = yBar - slope * xBar;
      for (const ri of rowIndices) {
        const rawRow = raw[ri];
        if (!rawRow) continue;
        const x = regPos.get(ri);
        rawRow[ci] = x === undefined ? null : intercept + slope * x;
      }
      return;
    }

    if (
      fn === "monthAgo" ||
      fn === "monthAgoChange" ||
      fn === "monthAgoChangePct" ||
      fn === "yearAgo" ||
      fn === "yearAgoChange" ||
      fn === "yearAgoChangePct"
    ) {
      const unit = fn.startsWith("monthAgo") ? "Monat" : "Jahr";
      for (const ri of rowIndices) {
        const rt = rowTuples[ri];
        const rawRow = raw[ri];
        if (!rt || !rawRow || rt.isSynthetic) continue;
        const ago = reader.evalTimeAgo(ri, cp.colTupleIdx, cp.measureKey, unit, -1);
        const cur = rawRow[baseCi];
        if (fn === "monthAgo" || fn === "yearAgo") {
          rawRow[ci] = ago;
        } else if (fn === "monthAgoChange" || fn === "yearAgoChange") {
          rawRow[ci] = cur !== null && cur !== undefined && ago !== null ? cur - ago : null;
        } else {
          rawRow[ci] = cur !== null && cur !== undefined && ago !== null && ago !== 0 ? ((cur - ago) / ago) * 100 : null;
        }
      }
      return;
    }

    // Running calculations: `cumulative`, `prev`, `prevChange`, `prevChangePct`
    let group: string | undefined;
    let sum: number | null = null;
    let prev: number | null = null;
    for (const ri of rowIndices) {
      const rt = rowTuples[ri];
      const rawRow = raw[ri];
      if (!rt || !rawRow || rt.isSynthetic) continue;
      const g = query.rows.length >= 2 ? rt.members.slice(0, -1).map((m) => m.key).join(AXIS_SEP) : "";
      if (group === undefined || g !== group) {
        group = g;
        sum = null;
        prev = null;
      }
      const v = rawRow[baseCi] ?? null;
      if (fn === "cumulative") {
        if (v !== null) sum = (sum ?? 0) + v;
        rawRow[ci] = sum;
      } else if (fn === "prev") {
        rawRow[ci] = prev;
      } else if (fn === "prevChange") {
        rawRow[ci] = v !== null && prev !== null ? v - prev : null;
      } else {
        rawRow[ci] = v !== null && prev !== null && prev !== 0 ? ((v - prev) / prev) * 100 : null;
      }
      prev = v;
    }
  };

  // Compute dimension-scoped running calcs BEFORE rowFilters / top (v1 parity!)
  for (let ci = 0; ci < numCols; ci++) {
    const cp = colPlan[ci];
    if (cp?.calc && cp.calc !== "pctOfTotal" && cp.calcScope === "dimension") {
      computeCalcColumn(ci, initialKept);
    }
  }

  // Preliminary `pctOfTotal` (or any visible calc targeted by rowFilters / top) before filtering
  const filterTargets = new Set<string>();
  for (const f of query.rowFilters ?? []) {
    if (f.measure) filterTargets.add(f.measure);
  }
  if (query.top) filterTargets.add(query.top.measure);
  for (let ci = 0; ci < numCols; ci++) {
    const cp = colPlan[ci];
    if (cp?.calc && filterTargets.has(cp.meta.measure) && cp.calcScope !== "dimension") {
      computeCalcColumn(ci, initialKept);
    }
  }

  // Helper: rounded value used by `rowFilters` and `top`
  const comparedVal = (ri: number, measureKey: string, colCoord: readonly string[] | undefined): number | null => {
    if (measureKey.includes("~")) {
      const ci = colPlan.findIndex((c) => c.meta.measure === measureKey && matchesColCoord(c.dimCoord, colCoord));
      const cp = ci >= 0 ? colPlan[ci] : undefined;
      return cp ? rounded(raw[ri]?.[ci], cp.meta.decimals) : null;
    }
    if (colCoord !== undefined && colCoord.length > 0) {
      const ci = colPlan.findIndex(
        (c) => !c.calc && c.measureKey === measureKey && matchesColCoord(c.dimCoord, colCoord),
      );
      const cp = ci >= 0 ? colPlan[ci] : undefined;
      if (cp) {
        const m = cubeMeasure(cube, measureKey);
        const dec = m ? measureDecimals(m) : cp.meta.decimals;
        return rounded(raw[ri]?.[ci], dec);
      }
      return null;
    }
    if (hasNonMeasureColDim) {
      // Cross table without colCoord -> compare row total across all columns (rounded)
      const m = cubeMeasure(cube, measureKey);
      if (!m) return null;
      return rounded(reader.evalRowMeasure(ri, measureKey, { kind: "allRegularCols" }), measureDecimals(m));
    }
    const ci = colPlan.findIndex((c) => !c.calc && c.measureKey === measureKey);
    const cp = ci >= 0 ? colPlan[ci] : undefined;
    if (cp) {
      const m = cubeMeasure(cube, measureKey);
      const dec = m ? measureDecimals(m) : cp.meta.decimals;
      return rounded(raw[ri]?.[ci], dec);
    }
    const m = cubeMeasure(cube, measureKey);
    if (!m) return null;
    return rounded(reader.evalRowMeasure(ri, measureKey, { kind: "unbound" }), measureDecimals(m));
  };

  // ── 5. Stage 5b: Numeric Measure Row Filters ──────────────────────────────
  let kept = initialKept;
  for (const f of query.rowFilters ?? []) {
    if (f.op === "matches" || f.op === "notMatches" || !f.measure || f.value === undefined) continue;
    const targetMeasure = f.measure;
    const numF: NumericRowFilter = { op: f.op, value: f.value, value2: f.value2 };
    kept = kept.filter((ri) => {
      const v = comparedVal(ri, targetMeasure, f.colCoord);
      return v !== null && passesNumericFilter(numF, v);
    });
  }

  // ── 6. Stage 6: Hide Empty (after formula evaluation, v2) ─────────────────
  if (!isV1 && query.hideEmpty?.rows) {
    kept = kept.filter((ri) => {
      const rawRow = raw[ri];
      if (!rawRow) return false;
      for (let ci = 0; ci < numCols; ci++) {
        if (!colPlan[ci]?.calc && rawRow[ci] !== null) return true;
      }
      return false;
    });
  }

  let activeColIndices: number[] = colPlan.map((_, i) => i);
  if (!isV1 && query.hideEmpty?.columns && kept.length > 0) {
    const keepBase = new Set<number>();
    for (let ci = 0; ci < numCols; ci++) {
      const cp = colPlan[ci];
      if (!cp || cp.calc) continue;
      if (kept.some((ri) => raw[ri]?.[ci] !== null && raw[ri]?.[ci] !== undefined)) keepBase.add(ci);
    }
    activeColIndices = activeColIndices.filter((ci) => {
      const cp = colPlan[ci];
      if (!cp) return false;
      return cp.calc ? keepBase.has(cp.baseColIdx) : keepBase.has(ci);
    });
  }

  // Measures represented in the total column (aligns 1:1 with visible columns when `hideEmpty.columns` is active)
  const totalMeasures =
    !isV1 && query.hideEmpty?.columns && measuresAxis === "columns"
      ? activeMeasures.filter((mk) =>
          activeColIndices.some((ci) => {
            const cp = colPlan[ci];
            return cp !== undefined && !cp.calc && cp.measureKey === mk;
          }),
        )
      : activeMeasures;

  // ── 7. Stage 7a: Top / Bottom N (+ optional `"All others"`) ───────────────
  let excludedRegularForOthers: number[] = [];
  let othersRaw: (number | null)[] | null = null;
  let othersTotal: (number | null)[] | null = null;

  if (query.top) {
    const top = query.top;
    const ranked: { ri: number; v: number }[] = [];
    for (const ri of kept) {
      const v = comparedVal(ri, top.measure, top.colCoord);
      if (v !== null) ranked.push({ ri, v });
    }
    // Equal values: earlier row in dimension order wins (stable tie-break)
    ranked.sort((a, b) => (top.dir === "top" ? b.v - a.v : a.v - b.v) || a.ri - b.ri);
    const winners = new Set(ranked.slice(0, top.n).map((r) => r.ri));
    if (!isV1 && top.others) {
      excludedRegularForOthers = kept.filter((ri) => !winners.has(ri) && !rowTuples[ri]?.isSynthetic);
    }
    kept = kept.filter((ri) => winners.has(ri));

    if (!isV1 && top.others && excludedRegularForOthers.length > 0) {
      const othersEval = reader.evalOthers({
        excludedRowIndices: excludedRegularForOthers,
        columns: colPlan.map((cp) => (!cp || cp.calc ? null : { colTupleIdx: cp.colTupleIdx, measureKey: cp.measureKey })),
        totalMeasures: showTotalColumn ? totalMeasures : null,
      });
      othersRaw = othersEval.cells;
      if (showTotalColumn && othersEval.totals) {
        othersTotal = totalMeasures.map((mk, idx) => {
          const m = cubeMeasure(cube, mk);
          return m ? rounded(othersEval.totals?.[idx], measureDecimals(m)) : null;
        });
      }
    }
  }

  // ── 8. Prepare Total Scope (Stage 8a) BEFORE `limit` ──────────────────────
  const totalRegularCount = rowTuples.reduce((n, r) => n + (r.isSynthetic ? 0 : 1), 0);
  const keptRegular = kept.filter((ri) => !rowTuples[ri]?.isSynthetic);
  const removedRegular = keptRegular.length < totalRegularCount;

  const visibleColTupleIndices = hasNonMeasureColDim
    ? [...new Set(activeColIndices.map((ci) => colPlan[ci]?.colTupleIdx).filter((x): x is number => x !== undefined))]
    : [];
  const visibleRowScope: RowMeasureScope = hasNonMeasureColDim
    ? { kind: "visibleCols", colTupleIndices: visibleColTupleIndices }
    : { kind: "unbound" };

  // Compute remaining visible-scoped calc columns before sorting if sort targets a calc column,
  // OR after sorting in native v2 when sort does not target them!
  const sortTargetsCalc = Boolean(query.sort?.by.includes("~"));
  if (isV1 || sortTargetsCalc) {
    for (let ci = 0; ci < numCols; ci++) {
      const cp = colPlan[ci];
      if (cp?.calc && cp.calcScope !== "dimension") {
        computeCalcColumn(ci, kept);
      }
    }
  }

  // ── 9. Build & Sort Rows ──────────────────────────────────────────────────
  interface BuiltRowEntry {
    origIdx: number;
    isOthers: boolean;
    row: CubeResultRow;
    rowSortTotal?: number | null;
  }

  const rowDisplayDecimals = (ri: number, ci: number): number => {
    const rt = rowTuples[ri];
    if (rt && measuresAxis === "rows") {
      const m = rowMeasureOf(rt);
      if (m) return measureDecimals(m);
    }
    return rt?.calcDecimals ?? colPlan[ci]?.meta.decimals ?? 0;
  };

  const built: BuiltRowEntry[] = [];
  for (const ri of kept) {
    const rt = rowTuples[ri];
    if (!rt) continue;
    const keys = rt.members.map((m) => m.key);
    const labels = rt.members.map((m) => m.label);
    const rowM = measuresAxis === "rows" ? rowMeasureOf(rt) : undefined;

    let rowTotal: (number | null)[] | undefined;
    if (showTotalColumn) {
      if (measuresAxis === "rows" && rowM) {
        rowTotal = [rounded(reader.evalRowMeasure(ri, rowM.key, visibleRowScope), measureDecimals(rowM))];
      } else {
        rowTotal = totalMeasures.map((mk) => {
          const m = cubeMeasure(cube, mk);
          return m ? rounded(reader.evalRowMeasure(ri, mk, visibleRowScope), measureDecimals(m)) : null;
        });
      }
    }

    const row: CubeResultRow = {
      key: query.rows.length > 0 ? rt.key : "gesamt",
      keys,
      label: query.rows.length > 0 ? labels.join(" · ") : "Gesamt",
      labels,
      values: activeColIndices.map((ci) => rounded(raw[ri]?.[ci], rowDisplayDecimals(ri, ci))),
      ...(rowTotal ? { total: rowTotal } : {}),
      ...(rt.isSynthetic ? { calculated: true as const } : {}),
      ...(!isV1 && rowM
        ? {
            ...(rowM.unit ? { unit: rowM.unit } : {}),
            decimals: measureDecimals(rowM),
            ...(rowM.formatKind ? { format: rowM.formatKind } : {}),
          }
        : {}),
      ...(!isV1 && rt.members.length > 0
        ? {
            depths: rt.members.map((m) => m.depth),
            paths: rt.members.map((m) => m.path),
            expandable: rt.members.map((m) => m.expandable),
            expanded: rt.members.map((m) => m.expanded),
          }
        : {}),
    };

    const rowSortTotal =
      query.sort?.total
        ? (() => {
            const sm = cubeMeasure(cube, query.sort.by);
            return sm ? rounded(reader.evalRowMeasure(ri, query.sort.by, visibleRowScope), measureDecimals(sm)) : null;
          })()
        : undefined;

    built.push({
      origIdx: ri,
      isOthers: false,
      row,
      ...(query.sort?.total ? { rowSortTotal } : {}),
    });
  }

  // Sort (keeping `"All others"` pinned at the bottom)
  if (query.sort) {
    const sort = query.sort;
    const dir = sort.dir === "asc" ? 1 : -1;
    if (sort.by === "label") {
      let useDimOrder = false;
      const r0 = query.rows.length === 1 ? query.rows[0] : undefined;
      if (r0) {
        if (r0.dim === MEASURES_DIM) {
          useDimOrder = true;
        } else {
          const ld = logicalDimension(cube, r0.dim);
          const lvlKey = r0.fixedLevel ?? query.dimensions[r0.dim]?.level ?? ld?.hierarchies[0]?.levels[0]?.key ?? r0.dim;
          const leg = cubeDimension(cube, lvlKey);
          const hier = ld ? hierarchyOf(ld, query.dimensions[r0.dim]?.hierarchy) : undefined;
          const lvl = hier?.levels.find((l) => l.key === lvlKey);
          useDimOrder = Boolean(ld?.kind === "time" || leg?.kind === "time" || leg?.members?.length || lvl?.members?.length);
        }
      }
      if (useDimOrder) {
        built.sort((a, b) => dir * (a.origIdx - b.origIdx));
      } else {
        built.sort((a, b) => dir * a.row.label.localeCompare(b.row.label, "de", { numeric: true }));
      }
    } else if (sort.total) {
      built.sort((a, b) => {
        const x = a.rowSortTotal ?? null;
        const y = b.rowSortTotal ?? null;
        if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
        return dir * (x - y);
      });
    } else {
      const sortColPos = activeColIndices.findIndex((ci) => {
        const cp = colPlan[ci];
        return cp !== undefined && cp.meta.measure === sort.by && matchesColCoord(cp.dimCoord, sort.colCoord);
      });
      if (sortColPos >= 0) {
        built.sort((a, b) => {
          const x = a.row.values[sortColPos] ?? null;
          const y = b.row.values[sortColPos] ?? null;
          if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
          return dir * (x - y);
        });
      }
    }
  }

  // Append synthetic `"All others"` row pinned after sorting
  if (othersRaw) {
    const othersVals = othersRaw;
    const padLen = Math.max(1, query.rows.length);
    const othersKeys = Array.from({ length: padLen }, (_, i) => (i === 0 ? OTHERS_ROW_KEY : ""));
    const othersLabels = Array.from({ length: padLen }, (_, i) => (i === 0 ? OTHERS_ROW_LABEL : ""));
    built.push({
      origIdx: rowTuples.length,
      isOthers: true,
      row: {
        key: OTHERS_ROW_KEY,
        keys: othersKeys,
        label: OTHERS_ROW_LABEL,
        labels: othersLabels,
        values: activeColIndices.map((ci) => rounded(othersVals[ci], colPlan[ci]?.meta.decimals ?? 0)),
        ...(othersTotal ? { total: othersTotal } : {}),
        calculated: true,
        isOthers: true,
      },
    });
  }

  // ── 10. Apply Limit (`hiddenRows`) ────────────────────────────────────────
  const maxRows = isV1 ? CUBE_LIMITS.maxRows : CUBE_LIMITS.v2.maxRows;
  const cap = Math.min(query.limit ?? maxRows, maxRows);
  const hiddenRows = Math.max(0, built.length - cap);
  const finalBuilt = hiddenRows > 0 ? built.slice(0, cap) : built;

  // In native v2 (when sort did not already trigger visible calcs), compute visible-scoped
  // `Add calculated` columns over the final visible row order (after Hide Empty, Top N, Sort, Limit)!
  if (!isV1 && !sortTargetsCalc && calcs.length > 0) {
    const visibleOrigIndices = finalBuilt.filter((b) => !b.isOthers).map((b) => b.origIdx);
    for (let visPos = 0; visPos < activeColIndices.length; visPos++) {
      const ci = activeColIndices[visPos];
      const cp = ci !== undefined ? colPlan[ci] : undefined;
      if (ci === undefined || !cp?.calc || cp.calcScope === "dimension") continue;
      if (cp.calc === "pctOfTotal" && othersRaw) {
        // With `"All others"`, total includes Top N + All others so shares sum to 100%
        const baseCi = cp.baseColIdx;
        let sum = othersRaw[baseCi] ?? 0;
        for (const ri of visibleOrigIndices) {
          if (!rowTuples[ri]?.isSynthetic) sum += raw[ri]?.[baseCi] ?? 0;
        }
        for (const entry of finalBuilt) {
          const baseV = entry.isOthers ? othersRaw[baseCi] : raw[entry.origIdx]?.[baseCi];
          const pct = baseV === null || baseV === undefined || sum === 0 ? null : (baseV / sum) * 100;
          entry.row.values[visPos] = rounded(pct, cp.meta.decimals);
        }
        continue;
      }
      computeCalcColumn(ci, visibleOrigIndices);
      for (const entry of finalBuilt) {
        if (!entry.isOthers) {
          entry.row.values[visPos] = rounded(raw[entry.origIdx]?.[ci], rowDisplayDecimals(entry.origIdx, ci));
        }
      }
    }
  }

  // ── 11. Build Final Totals Row & Grand Total ──────────────────────────────
  const finalColMeta: CubeResultColumn[] = [];
  const finalActiveCols: number[] = [];
  for (const ci of activeColIndices) {
    const cp = colPlan[ci];
    if (cp) {
      finalColMeta.push(cp.meta);
      finalActiveCols.push(ci);
    }
  }
  const totalsEval = reader.evalTotals({
    isV1,
    removedRegular,
    keptRegularIndices: keptRegular,
    excludedForOthersIndices: excludedRegularForOthers,
    visibleColTupleIndices,
    hasNonMeasureColDim,
    showTotalColumn,
    measuresAxis,
    colSpecs: finalActiveCols.map((ci) => {
      const cp = colPlan[ci];
      if (!cp) return null;
      if (!cp.calc) {
        return measuresAxis === "rows" ? null : { colTupleIdx: cp.colTupleIdx, measureKey: cp.measureKey };
      }
      if (cp.calc === "emptyAsZero") {
        return { colTupleIdx: cp.colTupleIdx, measureKey: cp.measureKey };
      }
      return null;
    }),
    grandTotalMeasures: showTotalColumn && measuresAxis !== "rows" ? totalMeasures : null,
  });

  const totals: (number | null)[] = finalActiveCols.map((ci, visPos) => {
    const cp = colPlan[ci];
    if (!cp) return null;
    if (!cp.calc) {
      if (measuresAxis === "rows") return null;
      return rounded(totalsEval.colTotals[visPos], cp.meta.decimals);
    }
    if (cp.calc === "pctOfTotal") {
      return built.some((b) => (!b.row.calculated || b.isOthers) && b.row.values[visPos] !== null) ? 100 : null;
    }
    if (cp.calc === "emptyAsZero") {
      const v = totalsEval.colTotals[visPos];
      return rounded(v ?? 0, cp.meta.decimals);
    }
    return null;
  });

  const grandTotal: (number | null)[] | undefined =
    showTotalColumn && measuresAxis !== "rows" && totalsEval.grandTotal
      ? totalMeasures.map((mk, idx) => {
          const m = cubeMeasure(cube, mk);
          return m ? rounded(totalsEval.grandTotal?.[idx], measureDecimals(m)) : null;
        })
      : undefined;

  // ── 12. Stage 8b: Conditional Cell Formatting (`query.cellFormats`, v2) ───
  const cellFormatRules = query.cellFormats;
  if (!isV1 && cellFormatRules && cellFormatRules.length > 0 && finalBuilt.length > 0) {
    const colFormats: ((CellFormatStyle | null)[] | null)[] = finalActiveCols.map((ci, visPos) => {
      const cp = colPlan[ci];
      if (!cp) return null;
      const cf = cellFormatRules.find(
        (ruleSet) => ruleSet.measure === cp.meta.measure && matchesColCoord(cp.dimCoord, ruleSet.colCoord),
      );
      if (!cf) return null;
      const colVals = finalBuilt.map((b) => b.row.values[visPos] ?? null);
      return evaluateCellFormatsForColumn(cf.rules, colVals);
    });
    if (colFormats.some((f) => f !== null)) {
      for (let r = 0; r < finalBuilt.length; r++) {
        const entry = finalBuilt[r];
        if (entry) {
          entry.row.cellFormats = finalActiveCols.map((_, visPos) => colFormats[visPos]?.[r] ?? null);
        }
      }
    }
  }

  return {
    cubeId: cube.id,
    cubeLabel: cube.label,
    columns: finalColMeta.map((c) => c.label),
    columnMeta: finalColMeta,
    rowFields,
    ...(columnField ? { columnField } : {}),
    ...(!isV1 ? { columnFields, measuresAxis } : {}),
    rows: finalBuilt.map((b) => b.row),
    totals,
    ...(grandTotal ? { grandTotal } : {}),
    show: { totalRow: showTotalRow, totalColumn: showTotalColumn },
    hiddenRows,
    ...(hiddenColumns > 0 ? { hiddenColumns } : {}),
  };
}

/**
 * Runs Stages 5b–8 on the evaluated in-memory grid and constructs the final `CubeResult`.
 * Preserved as a thin wrapper over `createMemoryGridReader` + `shapeResult` (Grid Seam, D1a).
 */
export function postprocessResult(
  cube: CubeDef,
  index: CubeIndex,
  query: CubeQueryV2,
  axes: ResolvedAxes,
  evaluator: CellEvaluator,
  calc: ReadonlyMap<string, ExprNode>,
): CubeResult {
  return shapeResult(cube, query, createMemoryGridReader(index, query, axes, evaluator), calc);
}
