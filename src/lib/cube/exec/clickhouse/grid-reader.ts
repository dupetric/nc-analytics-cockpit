/**
 * ClickHouse `GridReader` adapter behind the Grid Seam (Spec v2.0, D1a).
 *
 * Translates bounded ClickHouse aggregation rows (<= maxCells) into the exact
 * `GridReader` contract consumed by `shapeResult` (`postprocess.ts`):
 *   - Canonical E4 member ordering (`fixedMembers` -> SQL order -> `__NONE__` last)
 *   - Exact weighted `avg` aggregation via `(sum, count)` pairs for row totals,
 *     column totals, grand total, and `"All others"`
 *   - Exact deduplicated `distinctCount` totals from ClickHouse `GROUPING SETS`
 *   - Sandboxed post-aggregation calculated measures via `evalCalcExpr` (`expr.ts`)
 *     with exact `eval-cell.ts` missing-sum coercion semantics
 *
 * PURE module: no `fs`, no `next/*`, importable from client, server and scripts.
 */

import { AXIS_SEP, type AxisMember, type AxisTuple } from "../../axes";
import { evalCalcExpr, type ExprEvalHooks, type ExprNode } from "../../expr";
import {
  ALL_MEMBER_KEY,
  cubeMeasure,
  MEASURES_DIM,
  NONE_MEMBER_KEY,
  NONE_MEMBER_LABEL,
  type CubeDef,
} from "../../schema";
import { shiftTimeMemberByUnit } from "../../time";
import type { CubeQueryV2 } from "../../query";
import {
  CubeQueryError,
  type GridAxes,
  type GridReader,
  type OthersEvalSpec,
  type RowMeasureScope,
  type TotalsEvalSpec,
} from "../types";
import type { ClickHousePlan, CompiledAxisDim, CompiledBaseMeasure } from "./plan";

export type ClickHouseRow = Record<string, unknown>;

interface BaseMeasureCell {
  value: number | null;
  sum?: number;
  count?: number;
}

const CELL_SEP = "\u0002";

function toNumOrNull(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? (n === 0 ? 0 : n) : null;
}

function toStr(v: unknown): string {
  if (v === null || v === undefined) return NONE_MEMBER_KEY;
  const s = String(v);
  return s === "" ? NONE_MEMBER_KEY : s;
}

/** Sorts axis member tuples in canonical E4 order: fixedMembers -> SQL order -> `(none)` last. */
function compareMemberValues(
  dim: CompiledAxisDim,
  aKey: string,
  aOrd: number | string,
  bKey: string,
  bOrd: number | string,
): number {
  if (aKey === bKey) return 0;
  if (aKey === NONE_MEMBER_KEY) return 1;
  if (bKey === NONE_MEMBER_KEY) return -1;
  if (dim.fixedMembers && dim.fixedMembers.length > 0) {
    const ai = dim.fixedMembers.indexOf(aKey);
    const bi = dim.fixedMembers.indexOf(bKey);
    if (ai >= 0 && bi >= 0) return ai - bi;
    if (ai >= 0) return -1;
    if (bi >= 0) return 1;
  }
  if (typeof aOrd === "number" && typeof bOrd === "number") {
    if (aOrd !== bOrd) return aOrd - bOrd;
  } else {
    const cmp = String(aOrd).localeCompare(String(bOrd), "de", { numeric: true });
    if (cmp !== 0) return cmp;
  }
  return aKey.localeCompare(bKey, "de", { numeric: true });
}

function makeAxisMember(dim: CompiledAxisDim, key: string): AxisMember {
  if (key === ALL_MEMBER_KEY) {
    return {
      dim: dim.dim,
      hierarchy: dim.hierarchy,
      key: ALL_MEMBER_KEY,
      path: ALL_MEMBER_KEY,
      label: dim.allMemberLabel ?? dim.memberLabels[ALL_MEMBER_KEY] ?? `All ${dim.dim}`,
      level: ALL_MEMBER_KEY,
      depth: 0,
      expandable: true,
      expanded: Boolean(dim.includeAllParent),
      kind: "all",
    };
  }
  const isNone = key === NONE_MEMBER_KEY;
  const label = isNone ? NONE_MEMBER_LABEL : (dim.memberLabels[key] ?? key);
  return {
    dim: dim.dim,
    hierarchy: dim.hierarchy,
    key,
    path: `${dim.level}:${key}`,
    label,
    level: dim.level,
    depth: dim.includeAllParent ? 1 : 0,
    expandable: false,
    expanded: false,
    kind: isNone ? "none" : "regular",
  };
}

function makeMeasureMember(cube: CubeDef, mk: string): AxisMember {
  const m = cubeMeasure(cube, mk);
  return {
    dim: MEASURES_DIM,
    hierarchy: MEASURES_DIM,
    key: mk,
    path: `${MEASURES_DIM}:${mk}`,
    label: m?.label ?? mk,
    level: MEASURES_DIM,
    depth: 0,
    expandable: false,
    expanded: false,
    kind: "measure",
  };
}

interface DimTupleEntry {
  key: string;
  keys: string[];
  ords: (number | string)[];
  members: AxisMember[];
}

function compareDimTupleEntries(
  dims: readonly CompiledAxisDim[],
  a: DimTupleEntry,
  b: DimTupleEntry,
): number {
  for (let i = 0; i < dims.length; i++) {
    const d = dims[i]!;
    const cmp = compareMemberValues(d, a.keys[i]!, a.ords[i]!, b.keys[i]!, b.ords[i]!);
    if (cmp !== 0) return cmp;
  }
  return 0;
}

/** Extracts the spatial (non-Measure) key of an `AxisTuple`. */
function spatialKeyOf(t: AxisTuple | undefined): string {
  if (!t) return "";
  const parts: string[] = [];
  for (const m of t.members) {
    if (m.kind !== "measure") parts.push(m.key);
  }
  return parts.join(AXIS_SEP);
}

/** Merges multiple `BaseMeasureCell` slots according to the measure's aggregate function. */
function aggregateSlots(
  m: CompiledBaseMeasure,
  slots: readonly (BaseMeasureCell | undefined)[],
): number | null {
  if (m.aggregate === "distinctCount") {
    return null; // Non-additive — caller must supply exact GROUPING SETS rollup
  }
  if (m.aggregate === "avg") {
    let totalSum = 0;
    let totalCount = 0;
    for (const s of slots) {
      if (!s || !s.count) continue;
      totalSum += s.sum ?? 0;
      totalCount += s.count;
    }
    if (totalCount === 0) return null;
    const v = totalSum / totalCount;
    return v === 0 ? 0 : v;
  }
  if (m.aggregate === "sum") {
    let acc = 0;
    let any = false;
    for (const s of slots) {
      if (s && s.value !== null) {
        acc += s.value;
        any = true;
      }
    }
    if (!any) return null;
    return acc === 0 ? 0 : acc;
  }
  if (m.aggregate === "min") {
    let best = Infinity;
    let any = false;
    for (const s of slots) {
      if (s && s.value !== null) {
        if (s.value < best) best = s.value;
        any = true;
      }
    }
    if (!any) return null;
    return best === 0 ? 0 : best;
  }
  if (m.aggregate === "max") {
    let best = -Infinity;
    let any = false;
    for (const s of slots) {
      if (s && s.value !== null) {
        if (s.value > best) best = s.value;
        any = true;
      }
    }
    if (!any) return null;
    return best === 0 ? 0 : best;
  }
  return null;
}

/**
 * Evaluates a calculated measure (or base measure) over a base-measure lookup callback
 * with exact `eval-cell.ts` missing-sum coercion semantics.
 */
function evalMeasureWithLookup(
  cube: CubeDef,
  calc: ReadonlyMap<string, ExprNode>,
  measureKey: string,
  lookupBase: (mk: string) => number | null,
): number | null {
  const isSumBase = (mk: string): boolean => {
    const m = cubeMeasure(cube, mk);
    return Boolean(m && !m.calculated && (!m.aggregate || m.aggregate === "sum"));
  };

  const evalKey = (mk: string, visiting: Set<string>): number | null => {
    const ast = calc.get(mk);
    if (!ast) return lookupBase(mk);
    if (visiting.has(mk)) return null;
    visiting.add(mk);

    interface Frame {
      sawNonNull: boolean;
      coercedNullSum: boolean;
    }
    const frames: Frame[] = [{ sawNonNull: false, coercedNullSum: false }];
    const top = (): Frame => frames[frames.length - 1]!;

    const hooks: ExprEvalHooks = {
      inCondition: <T,>(fn: () => T): T => {
        frames.push({ sawNonNull: false, coercedNullSum: false });
        try {
          return fn();
        } finally {
          frames.pop();
        }
      },
    };

    const resolve = (refKey: string, raw = false): number | null => {
      const v = evalKey(refKey, visiting);
      if (v !== null) {
        top().sawNonNull = true;
        return v;
      }
      if (!raw && isSumBase(refKey)) {
        top().coercedNullSum = true;
        return 0;
      }
      return null;
    };

    const res = evalCalcExpr(ast, resolve, false, hooks);
    visiting.delete(mk);
    const frame = top();
    if (res === null || !Number.isFinite(res)) return null;
    if (frame.coercedNullSum && !frame.sawNonNull) return null;
    return res === 0 ? 0 : res;
  };

  return evalKey(measureKey, new Set());
}

/**
 * Builds a `GridReader` over ClickHouse result rows matching `shapeResult`'s contract.
 */
export function createClickHouseGridReader(
  plan: ClickHousePlan,
  cube: CubeDef,
  query: CubeQueryV2,
  calc: ReadonlyMap<string, ExprNode>,
  mainRows: readonly ClickHouseRow[],
  distinctRollupRows: readonly ClickHouseRow[] = [],
  showEmptyRows: readonly ClickHouseRow[] = [],
): GridReader {
  const baseByKey = new Map<string, CompiledBaseMeasure>();
  for (const bm of plan.baseMeasures) baseByKey.set(bm.key, bm);

  // ── 1. Collect unique spatial row & column tuples + cell base values ──────
  const rowEntryMap = new Map<string, DimTupleEntry>();
  const colEntryMap = new Map<string, DimTupleEntry>();
  // Map<`${rowSpatialKey}\u0002${colSpatialKey}`, Map<measureKey, BaseMeasureCell>>
  const cells = new Map<string, Map<string, BaseMeasureCell>>();

  const readOrd = (row: ClickHouseRow, dim: CompiledAxisDim): number | string => {
    const v = row[dim.orderAlias];
    if (v === null || v === undefined) return 0;
    if (dim.isTime || plan.unpivot) {
      const n = Number(v);
      return Number.isFinite(n) ? n : String(v);
    }
    return String(v);
  };

  const groupedRowDims = plan.rowDims.filter((d) => !d.isAllOnly);
  const groupedColDims = plan.colDims.filter((d) => !d.isAllOnly);
  const hasAnyGroupedDim = groupedRowDims.length > 0 || groupedColDims.length > 0;

  for (const row of mainRows) {
    // When all axis dims are collapsed to `__ALL__` (ungrouped SQL), ClickHouse still emits 1 row
    // of all-NULL measures if 0 facts matched WHERE — suppress it under NonEmpty semantics.
    if (!hasAnyGroupedDim && (plan.rowDims.length > 0 || plan.colDims.length > 0) && query.nonEmpty?.rows !== false) {
      const anyNonNull = plan.baseMeasures.some((bm) => toNumOrNull(row[bm.alias]) !== null);
      if (!anyNonNull) continue;
    }

    const rKeys = plan.rowDims.map((d) => (d.isAllOnly ? ALL_MEMBER_KEY : toStr(row[d.alias])));
    const rOrds = plan.rowDims.map((d) => (d.isAllOnly ? 0 : readOrd(row, d)));
    const rKey = rKeys.join(AXIS_SEP);

    const cKeys = plan.colDims.map((d) => (d.isAllOnly ? ALL_MEMBER_KEY : toStr(row[d.alias])));
    const cOrds = plan.colDims.map((d) => (d.isAllOnly ? 0 : readOrd(row, d)));
    const cKey = cKeys.join(AXIS_SEP);

    if (plan.rowDims.length > 0 && !rowEntryMap.has(rKey)) {
      rowEntryMap.set(rKey, {
        key: rKey,
        keys: rKeys,
        ords: rOrds,
        members: plan.rowDims.map((d, i) => makeAxisMember(d, rKeys[i]!)),
      });
    }
    if (plan.colDims.length > 0 && !colEntryMap.has(cKey)) {
      colEntryMap.set(cKey, {
        key: cKey,
        keys: cKeys,
        ords: cOrds,
        members: plan.colDims.map((d, i) => makeAxisMember(d, cKeys[i]!)),
      });
    }

    const cellKey = `${rKey}${CELL_SEP}${cKey}`;
    let slotMap = cells.get(cellKey);
    if (!slotMap) {
      slotMap = new Map();
      cells.set(cellKey, slotMap);
    }
    for (const bm of plan.baseMeasures) {
      const val = toNumOrNull(row[bm.alias]);
      const entry: BaseMeasureCell = { value: val };
      if (bm.sumAlias && bm.countAlias) {
        entry.sum = toNumOrNull(row[bm.sumAlias]) ?? 0;
        entry.count = toNumOrNull(row[bm.countAlias]) ?? 0;
      }
      slotMap.set(bm.key, entry);
    }
  }

  // Merge `showEmpty` members for single-row-dim queries
  if (plan.showEmptyDim && plan.rowDims.length === 1) {
    const dim = plan.showEmptyDim;
    const spec = query.dimensions[dim.dim];
    const allowedMembers =
      spec?.mode === "members" && spec.members && !spec.members.some((m) => m.t === "all")
        ? new Set(spec.members.filter((m): m is { t: "m"; k: string } => m.t === "m").map((m) => m.k))
        : null;

    for (const r of showEmptyRows) {
      const k = toStr(r.k);
      if (allowedMembers && !allowedMembers.has(k)) continue;
      if (!rowEntryMap.has(k)) {
        const ordRaw = r.ord;
        const ord =
          dim.isTime || plan.unpivot
            ? Number.isFinite(Number(ordRaw))
              ? Number(ordRaw)
              : String(ordRaw ?? "")
            : String(ordRaw ?? k);
        rowEntryMap.set(k, {
          key: k,
          keys: [k],
          ords: [ord],
          members: [makeAxisMember(dim, k)],
        });
      }
    }
  }

  // Sort spatial row & col entries in canonical E4 order
  const sortedRowEntries = [...rowEntryMap.values()].sort((a, b) =>
    compareDimTupleEntries(plan.rowDims, a, b),
  );
  const sortedColEntries = [...colEntryMap.values()].sort((a, b) =>
    compareDimTupleEntries(plan.colDims, a, b),
  );

  // ── 2. Index exact `distinctCount` rollups from `GROUPING SETS` ───────────
  const distinctMeasures = plan.baseMeasures.filter((m) => m.aggregate === "distinctCount");
  // grandTotals: measureKey -> value
  const distinctGrand = new Map<string, number | null>();
  // colTotals: `${colSpatialKey}|${measureKey}` -> value
  const distinctColTotal = new Map<string, number | null>();
  // rowTotals: `${rowSpatialKey}|${measureKey}` -> value
  const distinctRowTotal = new Map<string, number | null>();

  if (distinctRollupRows.length > 0 && distinctMeasures.length > 0) {
    const rLen = groupedRowDims.length;
    const cLen = groupedColDims.length;
    const allLen = rLen + cLen;
    // Standard SQL grouping(r_0..r_{rLen-1}, c_0..c_{cLen-1}):
    // bit = 1 means that column was aggregated (omitted from the grouping set).
    const grandMask = allLen === 0 ? 0 : (1 << allLen) - 1;
    // Column totals: all grouped rowDims omitted (1), all grouped colDims present (0)
    const colTotalMask = cLen > 0 ? ((1 << rLen) - 1) << cLen : -1;
    // Row totals: all grouped rowDims present (0), all grouped colDims omitted (1)
    const rowTotalMask = rLen > 0 && cLen > 0 ? (1 << cLen) - 1 : -1;

    for (const rr of distinctRollupRows) {
      const mask = Number(rr._grp_mask ?? 0);
      if (mask === grandMask) {
        for (const dm of distinctMeasures) {
          distinctGrand.set(dm.key, toNumOrNull(rr[dm.alias]));
        }
      } else if (mask === colTotalMask) {
        const cKey = plan.colDims
          .map((d) => (d.isAllOnly ? ALL_MEMBER_KEY : toStr(rr[d.alias])))
          .join(AXIS_SEP);
        for (const dm of distinctMeasures) {
          distinctColTotal.set(`${cKey}|${dm.key}`, toNumOrNull(rr[dm.alias]));
        }
      } else if (mask === rowTotalMask) {
        const rKey = plan.rowDims
          .map((d) => (d.isAllOnly ? ALL_MEMBER_KEY : toStr(rr[d.alias])))
          .join(AXIS_SEP);
        for (const dm of distinctMeasures) {
          distinctRowTotal.set(`${rKey}|${dm.key}`, toNumOrNull(rr[dm.alias]));
        }
      }
    }
  }

  // When a single row dim expanded `"__ALL__"` (`includeAllParent`), prepend the `"All <Dim>"`
  // parent row (depth 0) and materialize its rolled-up cells across child rows.
  const hasExpandedAllParentRow =
    plan.rowDims.length === 1 && Boolean(plan.rowDims[0]?.includeAllParent) && sortedRowEntries.length > 0;
  if (hasExpandedAllParentRow) {
    const rowDim = plan.rowDims[0]!;
    const childRowKeys = sortedRowEntries.map((e) => e.key);
    const colKeysForParent = sortedColEntries.length > 0 ? sortedColEntries.map((e) => e.key) : [""];
    for (const ck of colKeysForParent) {
      const parentSlot = new Map<string, BaseMeasureCell>();
      for (const bm of plan.baseMeasures) {
        if (bm.aggregate === "distinctCount") {
          const val =
            groupedColDims.length === 0
              ? (distinctGrand.get(bm.key) ?? null)
              : (distinctColTotal.get(`${ck}|${bm.key}`) ?? null);
          parentSlot.set(bm.key, { value: val });
        } else if (bm.aggregate === "avg") {
          let sum = 0;
          let count = 0;
          for (const rk of childRowKeys) {
            const s = cells.get(`${rk}${CELL_SEP}${ck}`)?.get(bm.key);
            if (s && s.count) {
              sum += s.sum ?? 0;
              count += s.count;
            }
          }
          parentSlot.set(bm.key, { value: count > 0 ? sum / count : null, sum, count });
        } else {
          const slots = childRowKeys.map((rk) => cells.get(`${rk}${CELL_SEP}${ck}`)?.get(bm.key));
          parentSlot.set(bm.key, { value: aggregateSlots(bm, slots) });
        }
      }
      cells.set(`${ALL_MEMBER_KEY}${CELL_SEP}${ck}`, parentSlot);
    }
    sortedRowEntries.unshift({
      key: ALL_MEMBER_KEY,
      keys: [ALL_MEMBER_KEY],
      ords: [-Infinity],
      members: [makeAxisMember(rowDim, ALL_MEMBER_KEY)],
    });
  }

  // Build final `rowTuples` and `colTuples` placing `Measures` on its axis
  const buildAxisTuples = (
    axisEntries: readonly { dim: string }[],
    spatialEntries: readonly DimTupleEntry[],
    includeMeasures: boolean,
  ): AxisTuple[] => {
    const measurePos = includeMeasures ? axisEntries.findIndex((e) => e.dim === MEASURES_DIM) : -1;
    const baseSpatial: DimTupleEntry[] =
      spatialEntries.length > 0
        ? [...spatialEntries]
        : axisEntries.every((e) => e.dim === MEASURES_DIM) || axisEntries.length === 0
          ? [{ key: "", keys: [], ords: [], members: [] }]
          : [];

    if (!includeMeasures || measurePos < 0) {
      return baseSpatial.map((sp) => ({
        key: sp.key,
        members: sp.members,
        isSynthetic: false,
        hasFormulaMember: false,
      }));
    }

    const out: AxisTuple[] = [];
    for (const sp of baseSpatial) {
      for (const mk of plan.activeMeasures) {
        const mm = makeMeasureMember(cube, mk);
        const members = [...sp.members];
        members.splice(measurePos, 0, mm);
        out.push({
          key: members.map((m) => m.key).join(AXIS_SEP),
          members,
          isSynthetic: false,
          hasFormulaMember: false,
        });
      }
    }
    return out;
  };

  const rowTuples = buildAxisTuples(query.rows, sortedRowEntries, plan.measuresAxis === "rows");
  const colTuples = buildAxisTuples(query.columns, sortedColEntries, plan.measuresAxis === "columns");
  const allRegularColTuples = colTuples;

  // Precompute spatial keys per rowTuple / colTuple
  const rowSpatialKeys = rowTuples.map(spatialKeyOf);
  const colSpatialKeys = colTuples.map(spatialKeyOf);

  // Unique spatial keys for visible/all columns
  const allUniqueColKeys = [...new Set(colSpatialKeys)];

  const uniqueColKeysFor = (colTupleIndices: readonly number[]): string[] => {
    const set = new Set<string>();
    for (const idx of colTupleIndices) {
      const k = colSpatialKeys[idx];
      if (k !== undefined) set.add(k);
    }
    return [...set];
  };

  const uniqueRowKeysFor = (rowIndices: readonly number[]): string[] => {
    const set = new Set<string>();
    for (const ri of rowIndices) {
      const k = rowSpatialKeys[ri];
      if (k !== undefined) set.add(k);
    }
    return [...set];
  };

  const lookupCellBase = (rKey: string, cKey: string, mk: string): number | null => {
    return cells.get(`${rKey}${CELL_SEP}${cKey}`)?.get(mk)?.value ?? null;
  };

  const axes: GridAxes = {
    activeMeasures: plan.activeMeasures,
    measuresAxis: plan.measuresAxis,
    rowFields: plan.rowFields,
    columnFields: plan.columnFields,
    ...(plan.columnField ? { columnField: plan.columnField } : {}),
    rowTuples,
    colTuples,
    allRegularColTuples,
    hiddenColumns: 0,
  };

  return {
    axes,

    evalCell(rowIdx, colTupleIdx, measureKey) {
      const rKey = rowSpatialKeys[rowIdx] ?? "";
      const cKey = colSpatialKeys[colTupleIdx] ?? "";
      return evalMeasureWithLookup(cube, calc, measureKey, (mk) => lookupCellBase(rKey, cKey, mk));
    },

    evalTimeAgo(rowIdx, colTupleIdx, measureKey, unit, offset) {
      const rt = rowTuples[rowIdx];
      if (!rt) return null;
      const nonMeasureMembers = rt.members.filter((m) => m.kind !== "measure");
      const timeDimIdx = plan.rowDims.findIndex((d) => d.isTime);
      if (timeDimIdx < 0) return null;
      const timeDim = plan.rowDims[timeDimIdx];
      const timeMember = nonMeasureMembers[timeDimIdx];
      if (!timeDim || !timeMember) return null;
      const shiftedKey = shiftTimeMemberByUnit(timeDim.level, timeMember.key, unit, offset);
      if (!shiftedKey) return null;
      const targetKeys = nonMeasureMembers.map((m, i) => (i === timeDimIdx ? shiftedKey : m.key));
      const targetRKey = targetKeys.join(AXIS_SEP);
      const cKey = colSpatialKeys[colTupleIdx] ?? "";
      return evalMeasureWithLookup(cube, calc, measureKey, (mk) => lookupCellBase(targetRKey, cKey, mk));
    },

    evalRowMeasure(rowIdx, measureKey, scope: RowMeasureScope) {
      const rKey = rowSpatialKeys[rowIdx] ?? "";
      const targetColKeys =
        scope.kind === "unbound"
          ? allUniqueColKeys.length > 0
            ? allUniqueColKeys
            : [""]
          : scope.kind === "allRegularCols"
            ? allUniqueColKeys
            : uniqueColKeysFor(scope.colTupleIndices);

      const isFullColSet = targetColKeys.length === allUniqueColKeys.length;

      return evalMeasureWithLookup(cube, calc, measureKey, (mk) => {
        const bm = baseByKey.get(mk);
        if (!bm) return null;
        if (targetColKeys.length === 1) {
          return lookupCellBase(rKey, targetColKeys[0]!, mk);
        }
        if (bm.aggregate === "distinctCount") {
          if (isFullColSet && distinctRowTotal.has(`${rKey}|${mk}`)) {
            return distinctRowTotal.get(`${rKey}|${mk}`) ?? null;
          }
          throw new CubeQueryError(
            "E_NOT_SUPPORTED",
            `Nicht-additive Zeilensumme für distinctCount-Kennzahl „${mk}“ über gefilterte Spalten wird in Phase 1 nicht unterstützt.`,
          );
        }
        const slots = targetColKeys.map((ck) => cells.get(`${rKey}${CELL_SEP}${ck}`)?.get(mk));
        return aggregateSlots(bm, slots);
      });
    },

    evalOthers(spec: OthersEvalSpec) {
      const excludedRowKeys = uniqueRowKeysFor(spec.excludedRowIndices);
      const cellResults = spec.columns.map((col) => {
        if (!col) return null;
        const cKey = colSpatialKeys[col.colTupleIdx] ?? "";
        return evalMeasureWithLookup(cube, calc, col.measureKey, (mk) => {
          const bm = baseByKey.get(mk);
          if (!bm) return null;
          if (bm.aggregate === "distinctCount") {
            throw new CubeQueryError(
              "E_NOT_SUPPORTED",
              `„All others“ für distinctCount-Kennzahl „${mk}“ wird in Phase 1 nicht unterstützt.`,
            );
          }
          const slots = excludedRowKeys.map((rk) => cells.get(`${rk}${CELL_SEP}${cKey}`)?.get(mk));
          return aggregateSlots(bm, slots);
        });
      });

      let totals: (number | null)[] | null = null;
      if (spec.totalMeasures) {
        totals = spec.totalMeasures.map((mk) =>
          evalMeasureWithLookup(cube, calc, mk, (baseKey) => {
            const bm = baseByKey.get(baseKey);
            if (!bm) return null;
            if (bm.aggregate === "distinctCount") {
              throw new CubeQueryError(
                "E_NOT_SUPPORTED",
                `„All others“-Zeilensumme für distinctCount-Kennzahl „${baseKey}“ wird in Phase 1 nicht unterstützt.`,
              );
            }
            const slots: (BaseMeasureCell | undefined)[] = [];
            for (const rk of excludedRowKeys) {
              for (const ck of allUniqueColKeys) {
                slots.push(cells.get(`${rk}${CELL_SEP}${ck}`)?.get(baseKey));
              }
            }
            return aggregateSlots(bm, slots);
          }),
        );
      }

      return { cells: cellResults, totals };
    },

    evalTotals(spec: TotalsEvalSpec) {
      const totalRowIndices =
        spec.excludedForOthersIndices.length > 0
          ? [...spec.keptRegularIndices, ...spec.excludedForOthersIndices]
          : spec.keptRegularIndices;
      const rawTotalRowKeys =
        plan.rowDims.length === 0
          ? [""]
          : uniqueRowKeysFor(totalRowIndices);
      // Avoid double-counting `"__ALL__"` parent + its children when `includeAllParent` is active.
      const totalRowKeys =
        hasExpandedAllParentRow && rawTotalRowKeys.length > 1
          ? rawTotalRowKeys.filter((k) => k !== ALL_MEMBER_KEY)
          : rawTotalRowKeys;
      const leafRowCount = hasExpandedAllParentRow ? sortedRowEntries.length - 1 : sortedRowEntries.length;
      const allRowsIncluded =
        plan.rowDims.length === 0 ||
        (!spec.removedRegular && spec.excludedForOthersIndices.length === 0) ||
        totalRowKeys.length === leafRowCount;

      const colTotals = spec.colSpecs.map((cs) => {
        if (!cs) return null;
        const cKey = colSpatialKeys[cs.colTupleIdx] ?? "";
        return evalMeasureWithLookup(cube, calc, cs.measureKey, (mk) => {
          const bm = baseByKey.get(mk);
          if (!bm) return null;
          if (bm.aggregate === "distinctCount") {
            if (totalRowKeys.length === 0) return null;
            if (totalRowKeys.length === 1) {
              return lookupCellBase(totalRowKeys[0]!, cKey, mk);
            }
            if (allRowsIncluded) {
              if (groupedColDims.length === 0 && distinctGrand.has(mk)) {
                return distinctGrand.get(mk) ?? null;
              }
              if (distinctColTotal.has(`${cKey}|${mk}`)) {
                return distinctColTotal.get(`${cKey}|${mk}`) ?? null;
              }
            }
            throw new CubeQueryError(
              "E_NOT_SUPPORTED",
              `Nicht-additive Spaltensumme für distinctCount-Kennzahl „${mk}“ nach Zeilenfilter wird in Phase 1 nicht unterstützt.`,
            );
          }
          const slots = totalRowKeys.map((rk) => cells.get(`${rk}${CELL_SEP}${cKey}`)?.get(mk));
          return aggregateSlots(bm, slots);
        });
      });

      let grandTotal: (number | null)[] | undefined;
      if (spec.grandTotalMeasures) {
        const visCols = spec.hasNonMeasureColDim
          ? spec.isV1
            ? allUniqueColKeys
            : uniqueColKeysFor(spec.visibleColTupleIndices)
          : [""];
        const allColsIncluded = visCols.length === allUniqueColKeys.length || !spec.hasNonMeasureColDim;

        grandTotal = spec.grandTotalMeasures.map((mk) =>
          evalMeasureWithLookup(cube, calc, mk, (baseKey) => {
            const bm = baseByKey.get(baseKey);
            if (!bm) return null;
            if (bm.aggregate === "distinctCount") {
              if (totalRowKeys.length === 0 || visCols.length === 0) return null;
              if (allRowsIncluded && allColsIncluded && distinctGrand.has(baseKey)) {
                return distinctGrand.get(baseKey) ?? null;
              }
              throw new CubeQueryError(
                "E_NOT_SUPPORTED",
                `Nicht-additive Gesamtsumme für distinctCount-Kennzahl „${baseKey}“ nach Filter wird in Phase 1 nicht unterstützt.`,
              );
            }
            const slots: (BaseMeasureCell | undefined)[] = [];
            for (const rk of totalRowKeys) {
              for (const ck of visCols) {
                slots.push(cells.get(`${rk}${CELL_SEP}${ck}`)?.get(baseKey));
              }
            }
            return aggregateSlots(bm, slots);
          }),
        );
      }

      return { colTotals, grandTotal };
    },
  };
}
