/**
 * Cube engine: aggregates a cube's facts for a structured query.
 *
 * One pass over the facts builds the aggregation states for every cell
 * (row × column × measure) and for the totals, so the cost is linear in the
 * number of facts regardless of how many rows and columns the result has.
 * Calculated measures and calculated dimension members are evaluated per cell
 * AFTER aggregation from the states of the same grid (with per-cell
 * memoization). Totals after row filters / top-n are computed by merging the
 * associative `Agg` monoids of the kept rows (O(rows × cols), no second pass
 * over the raw facts).
 *
 * Order of the steps (later steps see the result of the earlier ones):
 *   1. aggregate                       5. top / bottom n rows
 *   2. rows in dimension order         6. totals of the remaining rows (monoid merge)
 *   3. cumulative / previous period    7. % of total
 *   4. row filters                     8. sort   9. limit
 * Running calculations (3) come before any row is removed or moved, so "previous"
 * always means the previous member of the dimension, not the previous visible row.
 *
 * PURE module: importable from client components, server code and scripts.
 */

import { calcRefs, evalCalcExpr, type ExprNode } from "./expr";
import { MdxQueryError } from "./mdx";
import { evalMemberExpr, memberExprRefs, type CompiledCalculatedMembers } from "./member-expr";
import { calcKey, CUBE_LIMITS, prepareCubeQuery, type CalcFn, type CalculatedMember, type CubeQuery, type RowFilter } from "./query";
import type { CubeDef, CubeDimension, CubeFact, CubeField, CubeMeasure } from "./schema";
import { cubeDimension, cubeField, cubeMeasure } from "./schema";

/** A field on an axis of a result: its key, its label, its dimension and how headers call it. */
export type CubeResultField = CubeField;

export interface CubeResultColumn {
  /** Measure key of this column; for a calc column its key `${of}~${fn}` (`calcKey`). */
  measure: string;
  /** Member of the column dimension (cross table), if any. */
  member?: string;
  /** Full label; in a cross table with several columns per member "member · measure". */
  label: string;
  decimals: number;
  unit?: string;
  /** Set on calc columns ("% of total", cumulative, previous period …). */
  calc?: CalcFn;
  /** Base measure key of a calc column. */
  of?: string;
  /** Label of the measure / calc column without the member (for two-level headers). */
  measureLabel: string;
  /** Label of the column member (cross table). */
  memberLabel?: string;
  /** True when `member` is a calculated dimension member (not part of raw totals). */
  calculatedMember?: true;
}

export interface CubeResultRow {
  key: string;
  /** One raw member key per row dimension (the labels may differ from the keys). */
  keys: string[];
  /** All row dimension labels joined, e.g. "VPS · < 24 h". */
  label: string;
  /** One label per row dimension. */
  labels: string[];
  /** One value per column; null = no facts contributed. */
  values: (number | null)[];
  /**
   * Total over all column members, one value per selected measure. Only with a
   * column dimension and `totalColumn`. Aggregated from the facts of the row
   * (an average stays an average), calculated measures evaluated on that total.
   */
  total?: (number | null)[];
  /** True when at least one row dimension member on this row is a calculated member. */
  calculated?: true;
}

export interface CubeResult {
  cubeId: string;
  cubeLabel: string;
  /** Column labels, in order (same length as `columnMeta`). */
  columns: string[];
  columnMeta: CubeResultColumn[];
  /**
   * The fields on the rows, in order; empty for a single total row. Every field
   * says what it is called (`label`) and which dimension it belongs to, so a
   * view never has to look into the cube to label an axis.
   */
  rowFields: CubeResultField[];
  /** The field across the columns of a cross table: its members head the columns. */
  columnField?: CubeResultField;
  rows: CubeResultRow[];
  /**
   * Totals per column over ALL matching facts (not the sum of the shown rows).
   * After a row filter or top/bottom n: over the facts of the remaining rows.
   * Calc columns: "% of total" is 100 when it has any value, the others are null.
   */
  totals: (number | null)[];
  /** Total of the total column, one value per selected measure (see `CubeResultRow.total`). */
  grandTotal?: (number | null)[];
  /** Which totals the query asks to show; `totals` is filled either way. */
  show: { totalRow: boolean; totalColumn: boolean };
  /** Rows that exist beyond `limit` / the hard cap. */
  hiddenRows: number;
  /** Column members omitted because they exceeded `CUBE_LIMITS.maxColumnMembers` (absent when 0). */
  hiddenColumns?: number;
}

const MAX_ROWS = CUBE_LIMITS.maxRows;
const MAX_COLUMN_MEMBERS = CUBE_LIMITS.maxColumnMembers;
const SEP = "\u0001";

type Agg = { sum: number; count: number; min: number; max: number };
type Cells = Map<string, Agg>;

function round(v: number, decimals: number): number {
  const f = 10 ** decimals;
  const out = Math.round(v * f) / f;
  return out === 0 ? 0 : out;
}

function measureDecimals(m: CubeMeasure): number {
  if (m.decimals !== undefined) return m.decimals;
  return m.calculated || m.aggregate === "avg" ? 1 : 0;
}

/** Merges `src` into `target` (associative monoid for sum/avg/min/max). */
function mergeAggInto(target: Agg | undefined, src: Agg): Agg {
  if (!target) return { sum: src.sum, count: src.count, min: src.min, max: src.max };
  target.sum += src.sum;
  target.count += src.count;
  if (src.min < target.min) target.min = src.min;
  if (src.max > target.max) target.max = src.max;
  return target;
}

/** Members in schema order first, then in the order the facts introduce them. */
function orderMembers(dim: CubeDimension, seen: string[]): string[] {
  if (!dim.members) return seen;
  const set = new Set(seen);
  return [...dim.members.filter((m) => set.has(m)), ...seen.filter((m) => !dim.members!.includes(m))];
}

/** Base measures needed for the selected (possibly calculated) measures. */
function neededBaseMeasures(selected: string[], calc: Map<string, ExprNode>): Set<string> {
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

/** Label, rounding and unit of a calc column. The labels are the ones eazyBI generates. */
function calcColumn(fn: CalcFn, m: CubeMeasure): { label: string; decimals: number; unit?: string } {
  const same = { decimals: measureDecimals(m), ...(m.unit ? { unit: m.unit } : {}) };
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
  }
}

function passes(f: RowFilter, v: number): boolean {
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
      // inclusive, and tolerant of bounds entered the other way round
      const other = f.value2 ?? f.value;
      return v >= Math.min(f.value, other) && v <= Math.max(f.value, other);
    }
  }
}

/** Resolves which base member keys a formula calculated member depends on (or "ALL" if [ALL] is referenced). */
function formulaDependencies(
  cmKey: string,
  compiled: CompiledCalculatedMembers,
  visited = new Set<string>(),
): { needAll: boolean; members: Set<string> } {
  const members = new Set<string>();
  let needAll = false;
  if (visited.has(cmKey)) return { needAll, members };
  visited.add(cmKey);

  const agg = compiled.aggregates.get(cmKey);
  if (agg) {
    for (const m of agg) members.add(m);
    return { needAll, members };
  }
  const node = compiled.exprs.get(cmKey);
  if (!node) {
    members.add(cmKey);
    return { needAll, members };
  }
  const hasAll = (n: typeof node): boolean => {
    if (n.type === "all") return true;
    if (n.type === "neg") return hasAll(n.arg);
    if (n.type === "bin") return hasAll(n.left) || hasAll(n.right);
    if (n.type === "call") return n.args.some(hasAll);
    return false;
  };
  if (hasAll(node)) needAll = true;
  for (const ref of memberExprRefs(node)) {
    if (compiled.exprs.has(ref) || compiled.aggregates.has(ref)) {
      const sub = formulaDependencies(ref, compiled, visited);
      if (sub.needAll) needAll = true;
      for (const m of sub.members) members.add(m);
    } else {
      members.add(ref);
    }
  }
  return { needAll, members };
}

/**
 * Runs a structured query. Throws `MdxQueryError` (German message) when the query
 * does not fit the cube, so the same function serves as the publish guard.
 */
export function executeQuery(source: CubeDef, facts: CubeFact[], q: CubeQuery): CubeResult {
  const prep = prepareCubeQuery(source, q);
  if (!prep.ok) throw new MdxQueryError(prep.error);
  const { cube, calc, calcMembers } = prep.prepared;

  const base = neededBaseMeasures(q.measures, calc);
  const rowDims = q.rows.map((k) => cubeDimension(cube, k)!);
  const colDim = q.columns[0] ? cubeDimension(cube, q.columns[0])! : undefined;

  // Report-local calculated member definitions indexed by dimKey → key
  const cmByDim = new Map<string, CalculatedMember[]>();
  const cmLookup = new Map<string, CalculatedMember>();
  for (const cm of q.calculatedMembers ?? []) {
    const list = cmByDim.get(cm.dim) ?? [];
    list.push(cm);
    cmByDim.set(cm.dim, list);
    cmLookup.set(`${cm.dim}${SEP}${cm.key}`, cm);
  }

  /** Display label of a member: report alias → calculated member label → schema label → key. */
  const memberLabel = (dim: CubeDimension, key: string): string => {
    const alias = q.memberLabels?.[dim.key]?.[key];
    if (alias) return alias;
    const cm = cmLookup.get(`${dim.key}${SEP}${key}`);
    if (cm) return cm.label;
    return dim.memberLabels?.[key] ?? key;
  };

  // Pre-analyse filters:
  // - Expand aggregate calculated members in filters so page filters can select e.g. `cm_dringend`.
  // - On axis dimensions, if a filter selects a formula calculated member, keep track of the
  //   underlying regular members that must still be aggregated into `cells` (without adding them
  //   to the visible regular rows/columns or totals).
  const axisSet = new Set([...q.rows, ...q.columns]);
  const filters = q.filters.map((f) => {
    const compiled = calcMembers.get(f.dim);
    const direct = new Set(f.members);
    const expanded = new Set<string>();
    const formulaDeps = new Set<string>();
    let formulaNeedsAll = false;
    for (const m of f.members) {
      const agg = compiled?.aggregates.get(m);
      if (agg) {
        for (const leaf of agg) expanded.add(leaf);
      } else if (compiled?.exprs.has(m)) {
        if (axisSet.has(f.dim)) {
          const deps = formulaDependencies(m, compiled);
          if (deps.needAll) formulaNeedsAll = true;
          for (const d of deps.members) formulaDeps.add(d);
        }
      } else {
        expanded.add(m);
      }
    }
    return {
      dim: f.dim,
      /** Raw filter keys (including cm_* keys, used to decide which axis members are shown). */
      direct,
      /** Regular members whose facts count towards shown regular rows/totals/page-filter. */
      expanded,
      /** Extra regular members only needed to evaluate formula calculated members on an axis. */
      formulaDeps,
      formulaNeedsAll,
    };
  });

  const filtersFor = (dimKey: string) => filters.filter((f) => f.dim === dimKey);

  // "Nonempty" off: the members of the one row dimension are taken from ALL facts,
  // whatever their measure and whatever the other filters say – only a filter on
  // the row dimension itself still limits them. With no or two row dimensions
  // there is no single member list to complete, so the switch has no effect.
  const emptyDim = q.showEmpty && rowDims.length === 1 ? rowDims[0] : undefined;
  const emptyDimFilters = emptyDim ? filtersFor(emptyDim.key) : [];
  const allMembers: string[] = [];
  const allSeen = new Set<string>();

  const rowKeys = new Map<string, string[]>(); // rowKey → member per row dimension
  const colMembers: string[] = [];
  const colSeen = new Set<string>();
  // Regular members per row dimension observed in matching facts (needed for 2-dim [ALL] resolution & calculated rows)
  const seenRowMembersByDim: Set<string>[] = rowDims.map(() => new Set<string>());
  const seenRowMembersOrder: string[][] = rowDims.map(() => []);

  // 1. Single pass over the facts.
  // cell key = rowKey SEP colKey SEP measure; "" stands for "all rows" / "all columns".
  const cells: Cells = new Map();
  const addCell = (k: string, v: number): void => {
    const a = cells.get(k);
    if (a) {
      a.sum += v;
      a.count++;
      if (v < a.min) a.min = v;
      if (v > a.max) a.max = v;
    } else {
      cells.set(k, { sum: v, count: 1, min: v, max: v });
    }
  };

  facts: for (const f of facts) {
    if (emptyDim) {
      const v = f.dims[emptyDim.key];
      if (v !== undefined && !allSeen.has(v) && emptyDimFilters.every((flt) => flt.expanded.has(v))) {
        allSeen.add(v);
        allMembers.push(v);
      }
    }
    if (!base.has(f.measure) || !Number.isFinite(f.value)) continue;

    let countsAsRegular = true;
    for (const flt of filters) {
      const v = f.dims[flt.dim];
      if (v === undefined) continue facts;
      if (flt.expanded.has(v)) continue;
      if (axisSet.has(flt.dim) && (flt.formulaNeedsAll || flt.formulaDeps.has(v))) {
        countsAsRegular = false;
        continue;
      }
      continue facts;
    }

    const members: string[] = [];
    for (const d of rowDims) {
      const v = f.dims[d.key];
      if (v === undefined) continue facts; // a fact of another grain does not belong to this row axis
      members.push(v);
    }
    const row = members.join(SEP);
    let col = "";
    if (colDim) {
      const v = f.dims[colDim.key];
      if (v === undefined) continue;
      col = v;
    }

    addCell(row + SEP + col + SEP + f.measure, f.value);
    if (colDim) addCell(row + SEP + SEP + f.measure, f.value); // row total across all cols

    if (countsAsRegular) {
      if (colDim && !colSeen.has(col)) {
        // Only register as visible regular column member if directly permitted (not only expanded via aggregate cm)
        const colFlts = filtersFor(colDim.key);
        if (colFlts.length === 0 || colFlts.every((flt) => flt.direct.has(col))) {
          colSeen.add(col);
          colMembers.push(col);
        }
      }
      if (rowDims.length) {
        const rowVisible = rowDims.every((d, i) => {
          const rFlts = filtersFor(d.key);
          return rFlts.length === 0 || rFlts.every((flt) => flt.direct.has(members[i]));
        });
        if (rowVisible && !rowKeys.has(row)) rowKeys.set(row, members);
        for (let i = 0; i < rowDims.length; i++) {
          if (!seenRowMembersByDim[i].has(members[i])) {
            seenRowMembersByDim[i].add(members[i]);
            seenRowMembersOrder[i].push(members[i]);
          }
        }
        addCell(SEP + col + SEP + f.measure, f.value); // column total
        if (colDim) addCell(SEP + SEP + f.measure, f.value); // grand total
      }
    }
  }

  // Helper: active calculated members for an axis dimension (in definition order, respecting filters)
  const activeCalcMembers = (dimKey: string): CalculatedMember[] => {
    const list = cmByDim.get(dimKey) ?? [];
    if (!list.length) return [];
    const flts = filtersFor(dimKey);
    if (!flts.length) return list;
    return list.filter((cm) => flts.every((flt) => flt.direct.has(cm.key)));
  };

  const hasAnyCalcMembers = calcMembers.size > 0;
  const colCompiled = colDim ? calcMembers.get(colDim.key) : undefined;
  const rowCompiled = rowDims.map((d) => calcMembers.get(d.key));

  /**
   * Evaluator bound to a cell map (either pass-1 `cells` or the monoid-merged
   * totals map after row filtering / top-n). Memoizes every (row, col, measure)
   * lookup to guarantee O(E) evaluation even for chained/diamond formulas.
   */
  const valueIn = (cellMap: Cells) => {
    const memo = new Map<string, number | null>();

    /** Resolves an `Agg` for a base measure, expanding any aggregate calculated members. */
    const aggFor = (rowMembers: string[] | null, colMember: string | null, baseMeasure: string): Agg | undefined => {
      const colAggSet = colMember && colCompiled ? colCompiled.aggregates.get(colMember) : undefined;
      const rowAggSets = rowMembers
        ? rowMembers.map((m, i) => (rowCompiled[i] ? rowCompiled[i]!.aggregates.get(m) : undefined))
        : null;

      if (!colAggSet && (!rowAggSets || rowAggSets.every((s) => !s))) {
        const rk = rowMembers ? rowMembers.join(SEP) : "";
        const ck = colMember ?? "";
        return cellMap.get(rk + SEP + ck + SEP + baseMeasure);
      }

      const colKeys = colAggSet ? [...colAggSet] : [colMember ?? ""];
      let rowKeyList: string[];
      if (!rowMembers) {
        rowKeyList = [""];
      } else if (rowMembers.length === 1) {
        const s0 = rowAggSets![0];
        rowKeyList = s0 ? [...s0] : [rowMembers[0]];
      } else {
        const s0 = rowAggSets![0] ? [...rowAggSets![0]!] : [rowMembers[0]];
        const s1 = rowAggSets![1] ? [...rowAggSets![1]!] : [rowMembers[1]];
        rowKeyList = [];
        for (const a of s0) for (const b of s1) rowKeyList.push(a + SEP + b);
      }

      let merged: Agg | undefined;
      for (const rk of rowKeyList) {
        for (const ck of colKeys) {
          const a = cellMap.get(rk + SEP + ck + SEP + baseMeasure);
          if (a) merged = mergeAggInto(merged, a);
        }
      }
      return merged;
    };

    const readBase = (a: Agg | undefined, measureKey: string): number | null => {
      if (!a) return null;
      switch (cubeMeasure(cube, measureKey)!.aggregate) {
        case "avg":
          return a.sum / a.count;
        case "min":
          return a.min;
        case "max":
          return a.max;
        default:
          return a.sum;
      }
    };

    /** Evaluates `measureKey` for `[ALL]` along row dimension `dimIdx` while keeping the other row dim fixed. */
    const evalAllOnRowDim = (rowMembers: string[], dimIdx: number, colMember: string | null, measureKey: string): number | null => {
      if (rowDims.length === 1) return evalVal(null, colMember, measureKey);
      // 2 row dimensions: merge regular members along `dimIdx` holding the sibling dim constant
      const otherIdx = dimIdx === 0 ? 1 : 0;
      const regularAlong = seenRowMembersOrder[dimIdx];
      const baseEval = (mk: string): number | null => {
        const node = calc.get(mk);
        if (node) {
          let any = false;
          const res = evalCalcExpr(node, (ref, raw) => {
            const r = baseEval(ref);
            if (r !== null) any = true;
            return !raw && r === null && cubeMeasure(cube, ref)?.aggregate === "sum" ? 0 : r;
          });
          return any && res !== null && Number.isFinite(res) ? res : null;
        }
        let merged: Agg | undefined;
        for (const m of regularAlong) {
          const tuple = dimIdx === 0 ? [m, rowMembers[otherIdx]] : [rowMembers[otherIdx], m];
          const a = aggFor(tuple, colMember, mk);
          if (a) merged = mergeAggInto(merged, a);
        }
        const v = readBase(merged, mk);
        return v === null || !Number.isFinite(v) ? null : v;
      };
      return baseEval(measureKey);
    };

    const evalVal = (rowMembers: string[] | null, colMember: string | null, measureKey: string): number | null => {
      const mKey = (rowMembers ? rowMembers.join(SEP) : "*") + "\u0002" + (colMember ?? "*") + "\u0002" + measureKey;
      if (memo.has(mKey)) return memo.get(mKey)!;
      // Guard against unexpected recursion by seeding null before computing
      memo.set(mKey, null);

      let v: number | null;
      const isSumMeasure = !calc.has(measureKey) && cubeMeasure(cube, measureKey)?.aggregate === "sum";

      // 1. Column formula calculated member
      const colExpr = colMember && colCompiled ? colCompiled.exprs.get(colMember) : undefined;
      if (colExpr) {
        let any = false;
        const result = evalMemberExpr(
          colExpr,
          (ref, raw) => {
            const r = evalVal(rowMembers, ref, measureKey);
            if (r !== null) any = true;
            return !raw && r === null && isSumMeasure ? 0 : r;
          },
          (raw) => {
            const r = evalVal(rowMembers, null, measureKey);
            if (r !== null) any = true;
            return !raw && r === null && isSumMeasure ? 0 : r;
          },
        );
        v = any ? result : null;
      } else {
        // 2. Row formula calculated member (outer dim first, then inner dim)
        let rowFormulaIdx = -1;
        if (rowMembers && hasAnyCalcMembers) {
          for (let i = 0; i < rowMembers.length; i++) {
            if (rowCompiled[i]?.exprs.has(rowMembers[i])) {
              rowFormulaIdx = i;
              break;
            }
          }
        }
        if (rowFormulaIdx >= 0 && rowMembers) {
          const rExpr = rowCompiled[rowFormulaIdx]!.exprs.get(rowMembers[rowFormulaIdx])!;
          let any = false;
          const result = evalMemberExpr(
            rExpr,
            (ref, raw) => {
              const nextTuple = rowMembers.slice();
              nextTuple[rowFormulaIdx] = ref;
              const r = evalVal(nextTuple, colMember, measureKey);
              if (r !== null) any = true;
              return !raw && r === null && isSumMeasure ? 0 : r;
            },
            (raw) => {
              const r = evalAllOnRowDim(rowMembers, rowFormulaIdx, colMember, measureKey);
              if (r !== null) any = true;
              return !raw && r === null && isSumMeasure ? 0 : r;
            },
          );
          v = any ? result : null;
        } else {
          // 3. Calculated measure or base measure
          const node = calc.get(measureKey);
          if (node) {
            // Inside a calculation a count without facts is 0 ("no reopened Tickets this week"),
            // as long as the cell has any data at all; otherwise the result stays empty.
            // Inside `coalesce(...)` (`raw === true`), missing sum measures stay null so the fallback runs.
            let any = false;
            const result = evalCalcExpr(node, (ref, raw) => {
              const r = evalVal(rowMembers, colMember, ref);
              if (r !== null) any = true;
              return !raw && r === null && cubeMeasure(cube, ref)?.aggregate === "sum" ? 0 : r;
            });
            v = any ? result : null;
          } else {
            v = readBase(aggFor(rowMembers, colMember, measureKey), measureKey);
          }
        }
      }

      const out = v === null || !Number.isFinite(v) ? null : v;
      memo.set(mKey, out);
      return out;
    };

    return evalVal;
  };

  const value = valueIn(cells);

  // Columns: measures, or (member × measure) for a cross table; every calc column
  // directly after its base measure. Active calculated members on `colDim` follow regular members.
  const calcs = q.calcs ?? [];
  const perMember = q.measures.reduce((n, mk) => n + 1 + calcs.filter((c) => c.of === mk).length, 0);
  const allOrderedRegularCols = colDim ? orderMembers(colDim, colMembers) : [];
  const activeColCalcs = colDim ? activeCalcMembers(colDim.key) : [];
  const colCalcKeys = new Set(activeColCalcs.map((cm) => cm.key));
  const combinedCols = colDim ? [...allOrderedRegularCols, ...activeColCalcs.map((cm) => cm.key)] : [""];
  const hiddenColumns = colDim ? Math.max(0, combinedCols.length - MAX_COLUMN_MEMBERS) : 0;
  const orderedCols = colDim ? combinedCols.slice(0, MAX_COLUMN_MEMBERS) : [""];

  const columnMeta: CubeResultColumn[] = [];
  /** Per column: column member, base measure, and for a calc column its function and the index of its base column. */
  const columnKeys: { col: string | null; measure: string; calc?: CalcFn; baseIndex: number; isCalcMember: boolean }[] = [];
  for (const col of orderedCols) {
    const isCalcMember = colDim ? colCalcKeys.has(col) : false;
    const cmDef = isCalcMember && colDim ? cmLookup.get(`${colDim.key}${SEP}${col}`) : undefined;
    const inMember = colDim ? { member: col, memberLabel: memberLabel(colDim, col), ...(isCalcMember ? { calculatedMember: true as const } : {}) } : {};
    const label = (measureLabel: string): string =>
      colDim ? (perMember > 1 ? `${memberLabel(colDim, col)} · ${measureLabel}` : memberLabel(colDim, col)) : measureLabel;
    for (const mk of q.measures) {
      const m = cubeMeasure(cube, mk)!;
      const baseIndex = columnMeta.length;
      const unit = cmDef?.unit ?? m.unit;
      const decimals = cmDef?.decimals ?? measureDecimals(m);
      columnMeta.push({
        measure: mk,
        ...inMember,
        label: label(m.label),
        decimals,
        ...(unit ? { unit } : {}),
        measureLabel: m.label,
      });
      columnKeys.push({ col: colDim ? col : null, measure: mk, baseIndex, isCalcMember });
      for (const c of calcs) {
        if (c.of !== mk) continue;
        const cc = calcColumn(c.fn, m);
        columnMeta.push({
          measure: calcKey(mk, c.fn),
          ...inMember,
          label: label(cc.label),
          decimals: cc.decimals,
          ...(cc.unit ? { unit: cc.unit } : {}),
          calc: c.fn,
          of: mk,
          measureLabel: cc.label,
        });
        columnKeys.push({ col: colDim ? col : null, measure: mk, calc: c.fn, baseIndex, isCalcMember });
      }
    }
  }

  const rounded = (v: number | null, decimals: number): number | null => (v === null ? null : round(v, decimals));
  /** Rounded value of a selected measure as the table shows it. */
  const shown = (
    cellValue: (rowMembers: string[] | null, colMember: string | null, measureKey: string) => number | null,
    rowMembers: string[] | null,
    colMember: string | null,
    measureKey: string,
  ) => rounded(cellValue(rowMembers, colMember, measureKey), measureDecimals(cubeMeasure(cube, measureKey)!));

  // 2. Rows in the order of the first dimension's members, then the second's.
  // Calculated members on row dimensions are appended after regular members.
  type OrderedRow = { key: string; members: string[]; isCalc: boolean; calcDef?: CalculatedMember };
  let ordered: OrderedRow[];
  if (rowDims.length === 0) {
    ordered = [{ key: "", members: [], isCalc: false }];
  } else if (emptyDim) {
    // every row with data is in `allMembers` too: its facts passed the same filter on the row dimension
    const regFilter = filtersFor(emptyDim.key);
    const regMembers = regFilter.length ? allMembers.filter((m) => regFilter.every((flt) => flt.direct.has(m))) : allMembers;
    ordered = orderMembers(emptyDim, regMembers).map((m) => ({ key: m, members: [m], isCalc: false }));
    for (const cm of activeCalcMembers(emptyDim.key)) {
      ordered.push({ key: cm.key, members: [cm.key], isCalc: true, calcDef: cm });
    }
  } else {
    const entries: OrderedRow[] = [...rowKeys.entries()].map(([key, members]) => ({ key, members, isCalc: false }));
    const rank = rowDims.map((d, i) => {
      const order = orderMembers(d, [...new Set(entries.map((e) => e.members[i]))]);
      return new Map(order.map((m, idx) => [m, idx]));
    });
    ordered = entries.sort((a, b) => {
      for (let i = 0; i < rowDims.length; i++) {
        const diff = rank[i].get(a.members[i])! - rank[i].get(b.members[i])!;
        if (diff) return diff;
      }
      return 0;
    });

    // Append calculated members for row dimensions
    if (rowDims.length === 1) {
      for (const cm of activeCalcMembers(rowDims[0].key)) {
        ordered.push({ key: cm.key, members: [cm.key], isCalc: true, calcDef: cm });
      }
    } else if (rowDims.length === 2) {
      const c0 = activeCalcMembers(rowDims[0].key);
      const c1 = activeCalcMembers(rowDims[1].key);
      if (c1.length) {
        // For each existing outer regular member, add calculated inner members after its group
        const outerOrder = orderMembers(rowDims[0], [...new Set(ordered.map((e) => e.members[0]))]);
        const grouped: OrderedRow[] = [];
        for (const outer of outerOrder) {
          for (const e of ordered) if (e.members[0] === outer) grouped.push(e);
          for (const cm of c1) grouped.push({ key: outer + SEP + cm.key, members: [outer, cm.key], isCalc: true, calcDef: cm });
        }
        ordered = grouped;
      }
      if (c0.length) {
        const innerRegular = orderMembers(rowDims[1], seenRowMembersOrder[1].filter((m) => {
          const flts = filtersFor(rowDims[1].key);
          return flts.length === 0 || flts.every((flt) => flt.direct.has(m));
        }));
        const innerAll: { key: string; calcDef?: CalculatedMember }[] = [
          ...innerRegular.map((m) => ({ key: m })),
          ...c1.map((cm) => ({ key: cm.key, calcDef: cm })),
        ];
        for (const cm0 of c0) {
          for (const inner of innerAll) {
            ordered.push({ key: cm0.key + SEP + inner.key, members: [cm0.key, inner.key], isCalc: true, calcDef: inner.calcDef ?? cm0 });
          }
        }
      }
    }
  }

  // Unrounded values, row × column. Calc columns are derived from these and only
  // rounded at the very end, so e.g. the last cumulative value of a sum is exactly
  // the total and not a sum of rounded cells.
  const raw: (number | null)[][] = ordered.map(({ members }) => {
    const rArg = rowDims.length ? members : null;
    return columnKeys.map((c) => (c.calc ? null : value(rArg, c.col, c.measure)));
  });

  // 3. Running calculations, in dimension order. With two row dimensions each
  // group of the first dimension is a series of its own. Calculated rows do not
  // participate in running accumulation of regular rows.
  columnKeys.forEach((c, ci) => {
    if (!c.calc || c.calc === "pctOfTotal") return;
    let group: string | undefined;
    let sum: number | null = null;
    let prev: number | null = null;
    ordered.forEach((row, ri) => {
      if (row.isCalc) return;
      const g = rowDims.length === 2 ? row.members[0] : "";
      if (group === undefined || g !== group) {
        group = g;
        sum = null;
        prev = null;
      }
      const v = raw[ri][c.baseIndex];
      if (c.calc === "cumulative") {
        // empty until the first value, afterwards a row without data carries the sum on
        if (v !== null) sum = (sum ?? 0) + v;
        raw[ri][ci] = sum;
      } else if (c.calc === "prev") {
        raw[ri][ci] = prev;
      } else if (c.calc === "prevChange") {
        raw[ri][ci] = v !== null && prev !== null ? v - prev : null;
      } else {
        raw[ri][ci] = v !== null && prev !== null && prev !== 0 ? ((v - prev) / prev) * 100 : null;
      }
      prev = v;
    });
  });

  // If any row filter or top-n targets a `pctOfTotal` calc column, compute preliminary
  // shares over all regular rows so step 4/5 can compare against them (step 7 recomputes
  // final shares over the remaining rows afterwards).
  const needsPrelimPct =
    (q.rowFilters?.some((f) => f.measure.endsWith("~pctOfTotal")) ?? false) ||
    (q.top?.measure.endsWith("~pctOfTotal") ?? false);
  if (needsPrelimPct) {
    columnKeys.forEach((c, ci) => {
      if (c.calc !== "pctOfTotal") return;
      const sum = ordered.reduce((s, r, ri) => (r.isCalc ? s : s + (raw[ri][c.baseIndex] ?? 0)), 0);
      for (let ri = 0; ri < ordered.length; ri++) {
        const v = raw[ri][c.baseIndex];
        raw[ri][ci] = v === null || sum === 0 ? null : (v / sum) * 100;
      }
    });
  }

  // 4. + 5. Row filters and top / bottom n compare the value as it is shown
  // (rounded): in a cross table the column of `member`, without it the row total.
  // For calc columns (`~`), compares the calc column directly. A row without a value never passes.
  const compared = (ri: number, measureKey: string, member: string | undefined): number | null => {
    if (measureKey.includes("~")) {
      const ci = columnMeta.findIndex((c) => c.measure === measureKey && (member === undefined || c.member === member));
      return ci >= 0 ? rounded(raw[ri][ci], columnMeta[ci].decimals) : null;
    }
    const rArg = rowDims.length ? ordered[ri].members : null;
    return shown(value, rArg, member ?? null, measureKey);
  };
  let kept = ordered.map((_, i) => i);
  for (const f of q.rowFilters ?? []) {
    kept = kept.filter((i) => {
      const v = compared(i, f.measure, f.member);
      return v !== null && passes(f, v);
    });
  }
  if (q.top) {
    const top = q.top;
    const ranked = kept.flatMap((i) => {
      const v = compared(i, top.measure, top.member);
      return v === null ? [] : [{ i, v }];
    });
    // equal values: the earlier row in dimension order wins, so the result is stable
    ranked.sort((a, b) => (top.dir === "top" ? b.v - a.v : a.v - b.v) || a.i - b.i);
    const winners = new Set(ranked.slice(0, top.n).map((r) => r.i));
    // the remaining rows keep their dimension order; sorting is a separate step
    kept = kept.filter((i) => winners.has(i));
  }

  // 6. Totals. When regular rows were removed, merge the already-aggregated `Agg`
  // cells of the remaining regular rows (monoid merge: O(keptRows × cols), exact
  // for sum, avg, min, max and calculated measures without a second scan over facts).
  // Otherwise the totals stay over all matching facts, also with `limit`.
  const totalRegularCount = ordered.reduce((n, r) => n + (r.isCalc ? 0 : 1), 0);
  const keptRegular = kept.filter((i) => !ordered[i].isCalc);
  const removed = keptRegular.length < totalRegularCount;
  let totalValue = value;
  if (removed) {
    const mergedCells: Cells = new Map();
    if (keptRegular.length > 0 && rowDims.length > 0) {
      // Collect every column key that totals or formula column members may read
      const colsToMerge = new Set<string>([""]);
      if (colDim) {
        for (const c of allOrderedRegularCols) colsToMerge.add(c);
        // Also include regular members referenced by formula/aggregate column members
        for (const cm of activeColCalcs) {
          const deps = formulaDependencies(cm.key, colCompiled!);
          for (const d of deps.members) colsToMerge.add(d);
        }
      }
      for (const ri of keptRegular) {
        const rk = ordered[ri].key;
        for (const ck of colsToMerge) {
          for (const mk of base) {
            const src = cells.get(rk + SEP + ck + SEP + mk);
            if (!src) continue;
            const tk = SEP + ck + SEP + mk;
            mergedCells.set(tk, mergeAggInto(mergedCells.get(tk), src));
          }
        }
      }
    }
    totalValue = valueIn(mergedCells);
  }

  // 7. % of total: share of the column's sum over the remaining regular rows
  columnKeys.forEach((c, ci) => {
    if (c.calc !== "pctOfTotal") return;
    const sum = keptRegular.reduce((s, ri) => s + (raw[ri][c.baseIndex] ?? 0), 0);
    for (const ri of kept) {
      const v = raw[ri][c.baseIndex];
      raw[ri][ci] = v === null || sum === 0 ? null : (v / sum) * 100;
    }
  });

  const totalColumn = Boolean(q.totalColumn && colDim);
  type BuiltRow = { row: CubeResultRow; origIdx: number; rowSortTotal?: number | null };
  const built: BuiltRow[] = kept.map((ri) => {
    const { key, members, isCalc, calcDef } = ordered[ri];
    const labels = members.map((m, i) => memberLabel(rowDims[i], m));
    const rArg = rowDims.length ? members : null;
    const row: CubeResultRow = {
      key: rowDims.length ? key : "gesamt",
      keys: members,
      label: rowDims.length ? labels.join(" · ") : "Gesamt",
      labels,
      values: columnMeta.map((c, ci) => rounded(raw[ri][ci], calcDef?.decimals ?? c.decimals)),
      ...(totalColumn ? { total: q.measures.map((mk) => shown(value, rArg, null, mk)) } : {}),
      ...(isCalc ? { calculated: true } : {}),
    };
    return {
      row,
      origIdx: ri,
      ...(q.sort?.total ? { rowSortTotal: shown(value, rArg, null, q.sort.by) } : {}),
    };
  });

  const totals = columnKeys.map((c, ci) => {
    if (!c.calc) return rounded(totalValue(null, c.col, c.measure), columnMeta[ci].decimals);
    // a running value has no total; the shares of a column add up to 100 by definition
    return c.calc === "pctOfTotal" && built.some((b) => !b.row.calculated && b.row.values[ci] !== null) ? 100 : null;
  });

  // 8. Sort
  if (q.sort) {
    const sort = q.sort;
    const dir = sort.dir === "asc" ? 1 : -1;
    if (sort.by === "label") {
      // Time dimensions and dimensions with a fixed schema order keep chronological / schema order
      // instead of alphabetical localeCompare (which puts "Aug 2026" before "Nov 2026" before "Okt 2026").
      const useDimOrder = rowDims.length === 1 && (rowDims[0].kind === "time" || Boolean(rowDims[0].members));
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
      // Without `member` the first column of the measure, as before. A member that
      // is not among the columns leaves the rows unsorted rather than comparing
      // values that do not exist.
      const i = columnMeta.findIndex((c) => c.measure === sort.by && (sort.member === undefined || c.member === sort.member));
      if (i >= 0) {
        // rows without a value always go last
        built.sort((a, b) => {
          const x = a.row.values[i];
          const y = b.row.values[i];
          if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
          return dir * (x - y);
        });
      }
    }
  }

  let rows: CubeResultRow[] = built.map((b) => b.row);

  // 9. Limit
  const cap = Math.min(q.limit ?? MAX_ROWS, MAX_ROWS);
  const hiddenRows = Math.max(0, rows.length - cap);
  if (hiddenRows) rows = rows.slice(0, cap);

  return {
    cubeId: cube.id,
    cubeLabel: cube.label,
    columns: columnMeta.map((c) => c.label),
    columnMeta,
    rowFields: rowDims.map((d) => cubeField(cube, d.key)!),
    ...(colDim ? { columnField: cubeField(cube, colDim.key)! } : {}),
    rows,
    totals,
    ...(totalColumn ? { grandTotal: q.measures.map((mk) => shown(totalValue, null, null, mk)) } : {}),
    show: { totalRow: q.totalRow !== false, totalColumn },
    hiddenRows,
    ...(hiddenColumns > 0 ? { hiddenColumns } : {}),
  };
}

/** Members of every dimension that occur in the facts (for the filter pickers). */
export function dimensionMembers(cube: CubeDef, facts: CubeFact[]): Record<string, { key: string; label: string }[]> {
  const seen = new Map<string, string[]>(cube.dimensions.map((d) => [d.key, []]));
  const sets = new Map<string, Set<string>>(cube.dimensions.map((d) => [d.key, new Set()]));
  for (const f of facts) {
    for (const d of cube.dimensions) {
      const v = f.dims[d.key];
      if (v !== undefined && !sets.get(d.key)!.has(v)) {
        sets.get(d.key)!.add(v);
        seen.get(d.key)!.push(v);
      }
    }
  }
  const out: Record<string, { key: string; label: string }[]> = {};
  for (const d of cube.dimensions) {
    out[d.key] = orderMembers(d, seen.get(d.key)!)
      .slice(0, CUBE_LIMITS.filterMembers)
      .map((k) => ({ key: k, label: d.memberLabels?.[k] ?? k }));
  }
  return out;
}
