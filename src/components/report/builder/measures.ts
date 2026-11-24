/**
 * Report editor: what the measures panel, the formula dialog and the header menus
 * of the result table do to the query. Pure, like `model.ts`.
 *
 * Several keys of a query point at a selected measure (`sort`, `rowFilters`,
 * `top`, `calcs`). The query is only valid while they do, so every change that
 * removes a measure removes what pointed at it (`pruneMeasureRefs`).
 */

import { cubeColumnKey } from "@/components/report/CubeView";
import { calcKey, extendCube, type CalcFn, type CalculatedMeasure, type CubeQuery, type RowFilter, type RowFilterOp, type TopRows } from "@/lib/cube/query";
import type { CubeDef } from "@/lib/cube/schema";
import { removeMember, selectMember, tidy, type Member, type Refusal } from "./model";

export const MAX_MEASURES = 8;
const MAX_CALCS = 8;
const MAX_ROW_FILTERS = 8;
const MAX_CALCULATED = 8;

/** Drops sorting, row filters, top n and calc columns of measures that are no longer selected. */
function pruneMeasureRefs(q: CubeQuery): CubeQuery {
  const has = (k: string) => q.measures.includes(k);
  const calcs = q.calcs?.filter((c) => has(c.of));
  const calcKeys = new Set((calcs ?? []).map((c) => calcKey(c.of, c.fn)));
  const sortOk = q.sort && (q.sort.by === "label" || has(q.sort.by) || calcKeys.has(q.sort.by));
  return tidy({
    ...q,
    calcs,
    sort: sortOk ? q.sort : undefined,
    rowFilters: q.rowFilters?.filter((f) => has(f.measure)),
    top: q.top && has(q.top.measure) ? q.top : undefined,
  });
}

/** Click on a measure chip: select it (as the last column) or take it out. */
export function toggleMeasure(q: CubeQuery, key: string): CubeQuery | Refusal {
  if (q.measures.includes(key)) return removeMeasure(q, key);
  if (q.measures.length >= MAX_MEASURES) return { refused: `Mehr als ${MAX_MEASURES} Kennzahlen sind nicht möglich.` };
  return { ...q, measures: [...q.measures, key] };
}

export function removeMeasure(q: CubeQuery, key: string): CubeQuery {
  return pruneMeasureRefs({ ...q, measures: q.measures.filter((m) => m !== key) });
}

/** "Select this" on a measure header: keep only this measure. */
export function onlyMeasure(q: CubeQuery, key: string): CubeQuery {
  return pruneMeasureRefs({ ...q, measures: q.measures.filter((m) => m === key) });
}

/** Dragging a selected measure onto another one: it takes that position. */
export function reorderMeasure(q: CubeQuery, key: string, target: string): CubeQuery {
  const at = q.measures.indexOf(target);
  if (at < 0 || !q.measures.includes(key) || key === target) return q;
  const rest = q.measures.filter((m) => m !== key);
  return { ...q, measures: [...rest.slice(0, at), key, ...rest.slice(at)] };
}

// ── Header menus of the result table ─────────────────────────────────────────

/** Everything a click in a header or member menu can ask for. */
export type HeaderAction =
  | { type: "toggleCalc"; of: string; fn: CalcFn }
  | { type: "selectMeasure"; key: string }
  | { type: "removeMeasure"; key: string }
  /** `dir: null` = "No ordering". `by` is a measure key or the key of a calc column. */
  | { type: "order"; by: string; member?: string; dir: "asc" | "desc" | null }
  /** `top: null` = "Remove top/bottom". */
  | { type: "top"; top: TopRows | null }
  | { type: "filterRows"; filter: RowFilter }
  | { type: "clearRowFilter"; measure: string; member?: string }
  | { type: "selectMember"; dim: string; member: string }
  | { type: "removeMember"; dim: string; member: string; known: Member[] };

const sameColumn = (a: { measure: string; member?: string }, measure: string, member?: string) => a.measure === measure && a.member === member;

/** The row filter set on a column from its header menu, if any. */
export function rowFilterOf(q: CubeQuery, measure: string, member?: string): RowFilter | undefined {
  return q.rowFilters?.find((f) => sameColumn(f, measure, member));
}

export function hasCalc(q: CubeQuery, of: string, fn: CalcFn): boolean {
  return (q.calcs ?? []).some((c) => c.of === of && c.fn === fn);
}

export function applyHeaderAction(q: CubeQuery, action: HeaderAction): CubeQuery | Refusal {
  switch (action.type) {
    case "toggleCalc": {
      const calcs = q.calcs ?? [];
      if (hasCalc(q, action.of, action.fn)) {
        // sorting by the column goes with it
        return pruneMeasureRefs({ ...q, calcs: calcs.filter((c) => !(c.of === action.of && c.fn === action.fn)) });
      }
      if (calcs.length >= MAX_CALCS) return { refused: `Mehr als ${MAX_CALCS} berechnete Spalten sind nicht möglich.` };
      return { ...q, calcs: [...calcs, { of: action.of, fn: action.fn }] };
    }
    case "selectMeasure":
      return onlyMeasure(q, action.key);
    case "removeMeasure":
      return removeMeasure(q, action.key);
    case "order":
      return tidy({
        ...q,
        sort: action.dir === null ? undefined : { by: action.by, dir: action.dir, ...(action.member !== undefined ? { member: action.member } : {}) },
      });
    case "top":
      return tidy({ ...q, top: action.top ?? undefined });
    case "filterRows": {
      const f = action.filter;
      const filters = q.rowFilters ?? [];
      // one filter per column: applying again replaces it
      if (filters.some((x) => sameColumn(x, f.measure, f.member))) {
        return { ...q, rowFilters: filters.map((x) => (sameColumn(x, f.measure, f.member) ? f : x)) };
      }
      if (filters.length >= MAX_ROW_FILTERS) return { refused: `Mehr als ${MAX_ROW_FILTERS} Zeilenfilter sind nicht möglich.` };
      return { ...q, rowFilters: [...filters, f] };
    }
    case "clearRowFilter":
      return tidy({ ...q, rowFilters: q.rowFilters?.filter((f) => !sameColumn(f, action.measure, action.member)) });
    case "selectMember":
      return selectMember(q, action.dim, action.member);
    case "removeMember":
      return removeMember(q, action.dim, action.member, action.known);
  }
}

// ── Marks on the headers ─────────────────────────────────────────────────────

const OP_SIGN: Record<Exclude<RowFilterOp, "between">, string> = { gt: ">", gte: "≥", eq: "=", ne: "≠", lt: "<", lte: "≤" };
/** The operators in the order of the "Filter rows" select. */
export const ROW_FILTER_CHOICES: { op: RowFilterOp; label: string }[] = [
  { op: "gt", label: ">" },
  { op: "gte", label: "≥" },
  { op: "eq", label: "=" },
  { op: "ne", label: "≠" },
  { op: "lt", label: "<" },
  { op: "lte", label: "≤" },
  { op: "between", label: "between" },
];

const plain = new Intl.NumberFormat("de-DE", { maximumFractionDigits: 6 });

/** A row filter as short text: "> 10", "10 – 20". */
export function rowFilterText(f: Pick<RowFilter, "op" | "value" | "value2">): string {
  if (f.op === "between") return `${plain.format(f.value)} – ${plain.format(f.value2 ?? f.value)}`;
  return `${OP_SIGN[f.op]} ${plain.format(f.value)}`;
}

export function topText(top: TopRows): string {
  return `${top.dir === "top" ? "Top" : "Bottom"} ${top.n}`;
}

/** The badges of the table headers: which columns limit the rows ("Top 5", "> 10"). */
export function columnMarks(q: CubeQuery): Record<string, string> {
  const marks: Record<string, string> = {};
  const add = (measure: string, member: string | undefined, text: string) => {
    const key = cubeColumnKey(measure, member);
    marks[key] = marks[key] ? `${marks[key]} · ${text}` : text;
  };
  if (q.top) add(q.top.measure, q.top.member, topText(q.top));
  for (const f of q.rowFilters ?? []) add(f.measure, f.member, rowFilterText(f));
  return marks;
}

// ── Report-specific calculated measures ──────────────────────────────────────

/**
 * The key of a new report-specific measure, made from its name once. It is stored
 * in the report and in formulas of other measures, so it never changes afterwards.
 */
export function calculatedKey(name: string, taken: Iterable<string>): string {
  const slug =
    name
      .toLowerCase()
      .replace(/ä/g, "ae")
      .replace(/ö/g, "oe")
      .replace(/ü/g, "ue")
      .replace(/ß/g, "ss")
      .normalize("NFD")
      .replace(/\p{M}/gu, "")
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 34)
      .replace(/_+$/, "") || "kennzahl";
  const used = new Set(taken);
  let key = `calc_${slug}`;
  for (let n = 2; used.has(key); n++) key = `calc_${slug}_${n}`;
  return key;
}

/**
 * Adds a report-specific measure or replaces the one with the same key. A new one
 * is selected right away, like a measure the author clicked on. German error when
 * the formula does not fit the cube.
 */
export function saveCalculated(q: CubeQuery, cube: CubeDef, measure: CalculatedMeasure): CubeQuery | Refusal {
  const own = q.calculated ?? [];
  const exists = own.some((c) => c.key === measure.key);
  if (!exists && own.length >= MAX_CALCULATED) return { refused: `Mehr als ${MAX_CALCULATED} berechnete Kennzahlen je Report sind nicht möglich.` };
  const calculated = exists ? own.map((c) => (c.key === measure.key ? measure : c)) : [...own, measure];
  const checked = extendCube(cube, { calculated });
  if ("error" in checked) return { refused: checked.error };
  const next = { ...q, calculated };
  if (exists || q.measures.length >= MAX_MEASURES) return next;
  return { ...next, measures: [...q.measures, measure.key] };
}

/** Deletes a report-specific measure. Refused while another formula of the report uses it. */
export function deleteCalculated(q: CubeQuery, cube: CubeDef, key: string): CubeQuery | Refusal {
  const calculated = (q.calculated ?? []).filter((c) => c.key !== key);
  const checked = extendCube(cube, { calculated });
  if ("error" in checked) return { refused: `Die Kennzahl wird noch verwendet. ${checked.error}` };
  return removeMeasure({ ...q, calculated }, key);
}
