/**
 * Report editor: what the measures panel, the formula dialog and the header menus
 * of the result table do to the query. Pure, like `model.ts`.
 *
 * Several keys of a query point at a selected measure (`sort`, `rowFilters`,
 * `top`, `calcs`). The query is only valid while they do, so every change that
 * removes a measure removes what pointed at it (`pruneMeasureRefs`).
 */

import { cubeColumnKey } from "@/components/report/CubeView";
import { drillAcross, drillDown, drillUp } from "@/lib/cube/hierarchy";
import {
  calcKey,
  CUBE_LIMITS,
  cubeQueryError,
  extendCube,
  type CalcFn,
  type CalculatedMeasure,
  type CalculatedMember,
  type CubeQuery,
  type RowFilter,
  type RowFilterOp,
  type TopRows,
} from "@/lib/cube/query";
import type { CubeDef } from "@/lib/cube/schema";
import { removeMember, selectMember, tidy, type Member, type Refusal } from "./model";

export const MAX_MEASURES = CUBE_LIMITS.measures;
const MAX_CALCS = CUBE_LIMITS.calcs;
const MAX_ROW_FILTERS = CUBE_LIMITS.rowFilters;
const MAX_CALCULATED = CUBE_LIMITS.calculated;
const MAX_CALCULATED_MEMBERS = CUBE_LIMITS.calculatedMembers;

/** Drops sorting, row filters, top n and calc columns of measures that are no longer selected. */
function pruneMeasureRefs(q: CubeQuery): CubeQuery {
  const has = (k: string) => q.measures.includes(k);
  const calcs = q.calcs?.filter((c) => has(c.of));
  const calcKeys = new Set((calcs ?? []).map((c) => calcKey(c.of, c.fn)));
  const validCol = (k: string) => has(k) || calcKeys.has(k);
  const sortOk = q.sort && (q.sort.by === "label" || validCol(q.sort.by));
  return tidy({
    ...q,
    calcs,
    sort: sortOk ? q.sort : undefined,
    rowFilters: q.rowFilters?.filter((f) => validCol(f.measure)),
    top: q.top && validCol(q.top.measure) ? q.top : undefined,
  });
}

/** Click on a measure chip: select it (as the last column) or take it out. */
export function toggleMeasure(q: CubeQuery, key: string): CubeQuery | Refusal {
  if (q.measures.includes(key)) return removeMeasure(q, key);
  if (q.measures.length >= MAX_MEASURES) return { refused: `A maximum of ${MAX_MEASURES} measures is allowed.` };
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
  | { type: "removeMember"; dim: string; member: string; known: Member[] }
  | { type: "drillDown"; dim: string; member: string; targetLevel?: string }
  | { type: "drillUp"; dim: string; targetLevel?: string }
  | { type: "drillAcross"; dim: string; member: string; targetDim: string; targetAxis?: "rows" | "columns" }
  | { type: "renameMember"; dim: string; member: string; label: string | null };

const sameColumn = (a: { measure: string; member?: string }, measure: string, member?: string) => a.measure === measure && a.member === member;

/** The row filter set on a column from its header menu, if any. */
export function rowFilterOf(q: CubeQuery, measure: string, member?: string): RowFilter | undefined {
  return q.rowFilters?.find((f) => sameColumn(f, measure, member));
}

export function hasCalc(q: CubeQuery, of: string, fn: CalcFn): boolean {
  return (q.calcs ?? []).some((c) => c.of === of && c.fn === fn);
}

export function applyHeaderAction(q: CubeQuery, action: HeaderAction, cube?: CubeDef): CubeQuery | Refusal {
  switch (action.type) {
    case "toggleCalc": {
      const calcs = q.calcs ?? [];
      if (hasCalc(q, action.of, action.fn)) {
        // sorting, row filters and top-n referencing the removed calc column go with it
        return pruneMeasureRefs({ ...q, calcs: calcs.filter((c) => !(c.of === action.of && c.fn === action.fn)) });
      }
      if (calcs.length >= MAX_CALCS) return { refused: `A maximum of ${MAX_CALCS} calculated columns is allowed.` };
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
      if (filters.length >= MAX_ROW_FILTERS) return { refused: `A maximum of ${MAX_ROW_FILTERS} row filters is allowed.` };
      return { ...q, rowFilters: [...filters, f] };
    }
    case "clearRowFilter":
      return tidy({ ...q, rowFilters: q.rowFilters?.filter((f) => !sameColumn(f, action.measure, action.member)) });
    case "selectMember":
      return selectMember(q, action.dim, action.member);
    case "removeMember":
      return removeMember(q, action.dim, action.member, action.known);
    case "drillDown": {
      if (!cube) return { refused: "No cube loaded." };
      const res = drillDown(cube, q, "rows", action.dim, action.member, action.targetLevel);
      return res.ok ? res.query : { refused: res.error };
    }
    case "drillUp": {
      if (!cube) return { refused: "No cube loaded." };
      const res = drillUp(cube, q, "rows", action.dim, action.targetLevel);
      return res.ok ? res.query : { refused: res.error };
    }
    case "drillAcross": {
      if (!cube) return { refused: "No cube loaded." };
      const res = drillAcross(cube, q, "rows", action.dim, action.member, action.targetDim, action.targetAxis);
      return res.ok ? res.query : { refused: res.error };
    }
    case "renameMember": {
      const prevMap = { ...(q.memberLabels?.[action.dim] ?? {}) };
      const trimmed = action.label?.trim() ?? "";
      if (trimmed) prevMap[action.member] = trimmed;
      else delete prevMap[action.member];
      const nextAll = { ...(q.memberLabels ?? {}) };
      if (Object.keys(prevMap).length) nextAll[action.dim] = prevMap;
      else delete nextAll[action.dim];
      return tidy({ ...q, memberLabels: Object.keys(nextAll).length ? nextAll : undefined });
    }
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
  if (!exists && own.length >= MAX_CALCULATED) return { refused: `A maximum of ${MAX_CALCULATED} calculated measures per report is allowed.` };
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
  if ("error" in checked) return { refused: `The measure is still in use. ${checked.error}` };
  return removeMeasure({ ...q, calculated }, key);
}

// ── Report-specific calculated dimension members ─────────────────────────────

/** Generates a stable `cm_<slug>` key for a new calculated member in a dimension. */
export function calculatedMemberKey(name: string, taken: Iterable<string>): string {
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
      .replace(/_+$/, "") || "mitglied";
  const used = new Set(taken);
  let key = `cm_${slug}`;
  for (let n = 2; used.has(key); n++) key = `cm_${slug}_${n}`;
  return key;
}

/** Adds or updates a report-specific calculated dimension member. */
export function saveCalculatedMember(q: CubeQuery, cube: CubeDef, cm: CalculatedMember): CubeQuery | Refusal {
  const own = q.calculatedMembers ?? [];
  const exists = own.some((c) => c.dim === cm.dim && c.key === cm.key);
  if (!exists && own.length >= MAX_CALCULATED_MEMBERS) {
    return { refused: `A maximum of ${MAX_CALCULATED_MEMBERS} calculated members per report is allowed.` };
  }
  const calculatedMembers = exists
    ? own.map((c) => (c.dim === cm.dim && c.key === cm.key ? cm : c))
    : [...own, cm];
  const candidate = tidy({ ...q, calculatedMembers });
  // Validate against cube when measures exist (otherwise validate member syntax on a dummy measure)
  const checkQuery = candidate.measures.length ? candidate : { ...candidate, measures: [cube.measures[0]?.key ?? ""] };
  const err = checkQuery.measures[0] ? cubeQueryError(cube, checkQuery) : null;
  if (err) return { refused: err };
  return candidate;
}

/** Deletes a report-specific calculated member. Refused if another calculated member references it. */
export function deleteCalculatedMember(q: CubeQuery, cube: CubeDef, dim: string, key: string): CubeQuery | Refusal {
  const calculatedMembers = (q.calculatedMembers ?? []).filter((c) => !(c.dim === dim && c.key === key));
  // Drop references in filters for that dimension
  const filters = q.filters
    .map((f) => (f.dim === dim ? { ...f, members: f.members.filter((m) => m !== key) } : f))
    .filter((f) => f.members.length > 0);
  const candidate = tidy({ ...q, calculatedMembers, filters });
  const checkQuery = candidate.measures.length ? candidate : { ...candidate, measures: [cube.measures[0]?.key ?? ""] };
  const err = checkQuery.measures[0] ? cubeQueryError(cube, checkQuery) : null;
  if (err) return { refused: `The calculated member is still in use. ${err}` };
  return candidate;
}
