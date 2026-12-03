/**
 * Cube engine: aggregates a cube's facts for a structured query.
 *
 * One pass over the facts builds the aggregation states for every cell
 * (row × column × measure) and for the totals, so the cost is linear in the
 * number of facts regardless of how many rows and columns the result has.
 * Calculated measures are evaluated per cell AFTER aggregation from the states
 * of the same cell. The engine is declarative: it only knows names from the
 * cube schema and never executes anything from the query.
 *
 * Order of the steps (later steps see the result of the earlier ones):
 *   1. aggregate                       5. top / bottom n rows
 *   2. rows in dimension order         6. totals of the remaining rows
 *   3. cumulative / previous period    7. % of total
 *   4. row filters                     8. sort   9. limit
 * Running calculations (3) come before any row is removed or moved, so "previous"
 * always means the previous member of the dimension, not the previous visible row.
 *
 * PURE module: importable from client components, server code and scripts.
 */

import { calcRefs, evalCalcExpr, parseCalculatedMeasures, type ExprNode } from "./expr";
import { MdxQueryError } from "./mdx";
import { calcKey, cubeQueryError, extendCube, type CalcFn, type CubeQuery, type RowFilter } from "./query";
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
}

export interface CubeResult {
  cubeId: string;
  cubeLabel: string;
  /** Column labels, in order (same length as `columnMeta`). */
  columns: string[];
  columnMeta: CubeResultColumn[];
  /**
   * The fields on the rows, in order; empty for a single total row. Every field
   * says what it is called (`caption`) and which dimension it belongs to, so a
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
}

/** No result may have more rows than this; more are counted in `hiddenRows`. */
const MAX_ROWS = 1000;
const MAX_COLUMN_MEMBERS = 40;
const SEP = "\u0001";

type Agg = { sum: number; count: number; min: number; max: number };
type Cells = Map<string, Agg>;

function round(v: number, decimals: number): number {
  const f = 10 ** decimals;
  return Math.round(v * f) / f;
}

function measureDecimals(m: CubeMeasure): number {
  if (m.decimals !== undefined) return m.decimals;
  return m.calculated || m.aggregate === "avg" ? 1 : 0;
}

function memberLabel(dim: CubeDimension, key: string): string {
  return dim.memberLabels?.[key] ?? key;
}

/** Members in schema order first, then in the order the facts introduce them. */
function orderMembers(dim: CubeDimension, seen: string[]): string[] {
  if (!dim.members) return seen;
  const set = new Set(seen);
  return [...dim.members.filter((m) => set.has(m)), ...seen.filter((m) => !dim.members!.includes(m))];
}

/** Base measures needed for the selected (possibly calculated) measures. */
function neededBaseMeasures(cube: CubeDef, selected: string[], calc: Map<string, ExprNode>): Set<string> {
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

/**
 * Runs a structured query. Throws `MdxQueryError` (German message) when the query
 * does not fit the cube, so the same function serves as the publish guard.
 */
export function executeQuery(source: CubeDef, facts: CubeFact[], q: CubeQuery): CubeResult {
  const invalid = cubeQueryError(source, q);
  if (invalid) throw new MdxQueryError(invalid);
  // From here on only the extended cube is used: the report-specific calculated
  // measures of the query are ordinary calculated measures in it.
  const extended = extendCube(source, q);
  if ("error" in extended) throw new MdxQueryError(extended.error);
  const cube = extended.cube;

  const calc = parseCalculatedMeasures(cube);
  const base = neededBaseMeasures(cube, q.measures, calc);
  const rowDims = q.rows.map((k) => cubeDimension(cube, k)!);
  const colDim = q.columns[0] ? cubeDimension(cube, q.columns[0])! : undefined;
  const filters = q.filters.map((f) => ({ dim: f.dim, members: new Set(f.members) }));

  // "Nonempty" off: the members of the one row dimension are taken from ALL facts,
  // whatever their measure and whatever the other filters say – only a filter on
  // the row dimension itself still limits them. With no or two row dimensions
  // there is no single member list to complete, so the switch has no effect.
  const emptyDim = q.showEmpty && rowDims.length === 1 ? rowDims[0] : undefined;
  const emptyDimFilters = emptyDim ? filters.filter((f) => f.dim === emptyDim.key) : [];
  const allMembers: string[] = [];
  const allSeen = new Set<string>();

  const rowKeys = new Map<string, string[]>(); // rowKey → member per row dimension
  const colMembers: string[] = [];
  const colSeen = new Set<string>();

  /**
   * One pass over the facts. cell key = rowKey SEP colKey SEP measure; "" stands
   * for "all rows" / "all columns". With `only` just the facts of those rows are
   * aggregated – the second pass for the totals after rows were removed.
   */
  const aggregate = (only: Set<string> | null): Cells => {
    const cells: Cells = new Map();
    const add = (k: string, v: number): void => {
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
      if (emptyDim && !only) {
        const v = f.dims[emptyDim.key];
        if (v !== undefined && !allSeen.has(v) && emptyDimFilters.every((flt) => flt.members.has(v))) {
          allSeen.add(v);
          allMembers.push(v);
        }
      }
      if (!base.has(f.measure) || !Number.isFinite(f.value)) continue;
      for (const flt of filters) {
        const v = f.dims[flt.dim];
        if (v === undefined || !flt.members.has(v)) continue facts;
      }
      const members: string[] = [];
      for (const d of rowDims) {
        const v = f.dims[d.key];
        if (v === undefined) continue facts; // a fact of another grain does not belong to this row axis
        members.push(v);
      }
      const row = members.join(SEP);
      if (only && !only.has(row)) continue;
      let col = "";
      if (colDim) {
        const v = f.dims[colDim.key];
        if (v === undefined) continue;
        col = v;
        if (!colSeen.has(v)) {
          colSeen.add(v);
          colMembers.push(v);
        }
      }
      if (rowDims.length && !rowKeys.has(row)) rowKeys.set(row, members);

      add(row + SEP + col + SEP + f.measure, f.value);
      if (rowDims.length) add(SEP + col + SEP + f.measure, f.value); // column total
      if (colDim) {
        add(row + SEP + SEP + f.measure, f.value); // row total
        if (rowDims.length) add(SEP + SEP + f.measure, f.value); // grand total
      }
    }
    return cells;
  };

  /** Unrounded value of a measure in one cell of an aggregation; null = no data. */
  const valueIn = (cells: Cells) => {
    const value = (row: string, col: string, measureKey: string): number | null => {
      const node = calc.get(measureKey);
      let v: number | null;
      if (node) {
        // Inside a calculation a count without facts is 0 ("no reopened Tickets this week"),
        // as long as the cell has any data at all; otherwise the result stays empty.
        let any = false;
        const result = evalCalcExpr(node, (ref) => {
          const r = value(row, col, ref);
          if (r !== null) any = true;
          return r === null && cubeMeasure(cube, ref)?.aggregate === "sum" ? 0 : r;
        });
        v = any ? result : null;
      } else {
        const a = cells.get(row + SEP + col + SEP + measureKey);
        if (!a) return null;
        switch (cubeMeasure(cube, measureKey)!.aggregate) {
          case "avg":
            v = a.sum / a.count;
            break;
          case "min":
            v = a.min;
            break;
          case "max":
            v = a.max;
            break;
          default:
            v = a.sum;
        }
      }
      return v === null || !Number.isFinite(v) ? null : v;
    };
    return value;
  };

  // 1. Aggregate
  const cells = aggregate(null);
  const value = valueIn(cells);

  // Columns: measures, or (member × measure) for a cross table; every calc column
  // directly after its base measure.
  const calcs = q.calcs ?? [];
  const perMember = q.measures.reduce((n, mk) => n + 1 + calcs.filter((c) => c.of === mk).length, 0);
  const orderedCols = colDim ? orderMembers(colDim, colMembers).slice(0, MAX_COLUMN_MEMBERS) : [""];
  const columnMeta: CubeResultColumn[] = [];
  /** Per column: column member, base measure, and for a calc column its function and the index of its base column. */
  const columnKeys: { col: string; measure: string; calc?: CalcFn; baseIndex: number }[] = [];
  for (const col of orderedCols) {
    const inMember = colDim ? { member: col, memberLabel: memberLabel(colDim, col) } : {};
    const label = (measureLabel: string): string =>
      colDim ? (perMember > 1 ? `${memberLabel(colDim, col)} · ${measureLabel}` : memberLabel(colDim, col)) : measureLabel;
    for (const mk of q.measures) {
      const m = cubeMeasure(cube, mk)!;
      const baseIndex = columnMeta.length;
      columnMeta.push({ measure: mk, ...inMember, label: label(m.label), decimals: measureDecimals(m), ...(m.unit ? { unit: m.unit } : {}), measureLabel: m.label });
      columnKeys.push({ col, measure: mk, baseIndex });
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
        columnKeys.push({ col, measure: mk, calc: c.fn, baseIndex });
      }
    }
  }

  const rounded = (v: number | null, decimals: number): number | null => (v === null ? null : round(v, decimals));
  /** Rounded value of a selected measure as the table shows it. */
  const shown = (cellValue: (row: string, col: string, measureKey: string) => number | null, row: string, col: string, measureKey: string) =>
    rounded(cellValue(row, col, measureKey), measureDecimals(cubeMeasure(cube, measureKey)!));

  // 2. Rows in the order of the first dimension's members, then the second's
  let ordered: { key: string; members: string[] }[];
  if (rowDims.length === 0) {
    ordered = [{ key: "", members: [] }];
  } else if (emptyDim) {
    // every row with data is in `allMembers` too: its facts passed the same filter on the row dimension
    ordered = orderMembers(emptyDim, allMembers).map((m) => ({ key: m, members: [m] }));
  } else {
    const entries = [...rowKeys.entries()].map(([key, members]) => ({ key, members }));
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
  }

  // Unrounded values, row × column. Calc columns are derived from these and only
  // rounded at the very end, so e.g. the last cumulative value of a sum is exactly
  // the total and not a sum of rounded cells.
  const raw: (number | null)[][] = ordered.map(({ key }) => columnKeys.map((c) => (c.calc ? null : value(key, c.col, c.measure))));

  // 3. Running calculations, in dimension order. With two row dimensions each
  // group of the first dimension is a series of its own.
  columnKeys.forEach((c, ci) => {
    if (!c.calc || c.calc === "pctOfTotal") return;
    let group: string | undefined;
    let sum: number | null = null;
    let prev: number | null = null;
    ordered.forEach((row, ri) => {
      const g = rowDims.length === 2 ? row.members[0] : "";
      if (ri === 0 || g !== group) {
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

  // 4. + 5. Row filters and top / bottom n compare the value as it is shown
  // (rounded): in a cross table the column of `member`, without it the row total.
  // A row without a value never passes.
  const compared = (row: string, measureKey: string, member: string | undefined): number | null => shown(value, row, member ?? "", measureKey);
  let kept = ordered.map((_, i) => i);
  for (const f of q.rowFilters ?? []) {
    kept = kept.filter((i) => {
      const v = compared(ordered[i].key, f.measure, f.member);
      return v !== null && passes(f, v);
    });
  }
  if (q.top) {
    const top = q.top;
    const ranked = kept.flatMap((i) => {
      const v = compared(ordered[i].key, top.measure, top.member);
      return v === null ? [] : [{ i, v }];
    });
    // equal values: the earlier row in dimension order wins, so the result is stable
    ranked.sort((a, b) => (top.dir === "top" ? b.v - a.v : a.v - b.v) || a.i - b.i);
    const winners = new Set(ranked.slice(0, top.n).map((r) => r.i));
    // the remaining rows keep their dimension order; sorting is a separate step
    kept = kept.filter((i) => winners.has(i));
  }

  // 6. Totals. Rows were removed: aggregate the facts of the remaining rows again
  // (never sum rounded cells – an average or a ratio could not be summed anyway).
  // Otherwise the totals stay over all matching facts, also with `limit`.
  const removed = kept.length < ordered.length;
  const totalValue = removed ? valueIn(kept.length ? aggregate(new Set(kept.map((i) => ordered[i].key))) : new Map()) : value;

  // 7. % of total: share of the column's sum over the remaining rows
  columnKeys.forEach((c, ci) => {
    if (c.calc !== "pctOfTotal") return;
    const sum = kept.reduce((s, ri) => s + (raw[ri][c.baseIndex] ?? 0), 0);
    for (const ri of kept) {
      const v = raw[ri][c.baseIndex];
      raw[ri][ci] = v === null || sum === 0 ? null : (v / sum) * 100;
    }
  });

  const totalColumn = Boolean(q.totalColumn && colDim);
  let rows: CubeResultRow[] = kept.map((ri) => {
    const { key, members } = ordered[ri];
    const labels = members.map((m, i) => memberLabel(rowDims[i], m));
    return {
      key: rowDims.length ? key : "gesamt",
      keys: members,
      label: rowDims.length ? labels.join(" · ") : "Gesamt",
      labels,
      values: columnMeta.map((c, ci) => rounded(raw[ri][ci], c.decimals)),
      ...(totalColumn ? { total: q.measures.map((mk) => shown(value, key, "", mk)) } : {}),
    };
  });

  const totals = columnKeys.map((c, ci) => {
    if (!c.calc) return rounded(totalValue("", c.col, c.measure), columnMeta[ci].decimals);
    // a running value has no total; the shares of a column add up to 100 by definition
    return c.calc === "pctOfTotal" && rows.some((r) => r.values[ci] !== null) ? 100 : null;
  });

  // 8. Sort
  if (q.sort) {
    const sort = q.sort;
    const dir = sort.dir === "asc" ? 1 : -1;
    if (sort.by === "label") {
      rows.sort((a, b) => dir * a.label.localeCompare(b.label, "de", { numeric: true }));
    } else {
      // Without `member` the first column of the measure, as before. A member that
      // is not among the columns leaves the rows unsorted rather than comparing
      // values that do not exist.
      const i = columnMeta.findIndex((c) => c.measure === sort.by && (sort.member === undefined || c.member === sort.member));
      if (i >= 0) {
        // rows without a value always go last
        rows.sort((a, b) => {
          const x = a.values[i];
          const y = b.values[i];
          if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
          return dir * (x - y);
        });
      }
    }
  }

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
    ...(totalColumn ? { grandTotal: q.measures.map((mk) => shown(totalValue, "", "", mk)) } : {}),
    show: { totalRow: q.totalRow !== false, totalColumn },
    hiddenRows,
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
      .slice(0, 300)
      .map((k) => ({ key: k, label: memberLabel(d, k) }));
  }
  return out;
}
