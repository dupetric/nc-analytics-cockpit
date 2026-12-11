/**
 * Report editor v2: pure measure, calculated-measure, calculated-member and
 * result-table header-menu actions on `CubeQueryV2`.
 *
 * Every change that removes a measure or calc column prunes dependent `sort`,
 * `rowFilters`, `top`, `cellFormats` and `Measures` page references so the
 * query always remains valid.
 */

import { cubeColumnKey } from "@/components/report/CubeView";
import { drillAcross, drillDown, drillUp } from "@/lib/cube/hierarchy";
import {
  calcKey,
  CUBE_LIMITS,
  cubeQueryError,
  extendCube,
  MEASURES_DIM,
  type CalcFnV2,
  type CubeQueryV2,
  type MemberRef,
  type RowFilterOpV2,
} from "@/lib/cube/query";
import type { CubeDef } from "@/lib/cube/schema";
import {
  addBookmark,
  dimSpec,
  refuse,
  setAxisMembers,
  setMemberLabel,
  tidy,
  type Member,
  type Refusal,
} from "./model";

export const MAX_MEASURES = CUBE_LIMITS.v2.measures;
export const MAX_CALCS = CUBE_LIMITS.v2.calcs;
export const MAX_ROW_FILTERS = CUBE_LIMITS.rowFilters;
export const MAX_CALCULATED = CUBE_LIMITS.v2.calculated;
export const MAX_CALCULATED_MEMBERS = CUBE_LIMITS.v2.calculatedMembers;

export type CalculatedMeasureV2 = NonNullable<CubeQueryV2["calculated"]>[number];
export type CalculatedMemberV2 = NonNullable<CubeQueryV2["calculatedMembers"]>[number];
export type RowFilterV2 = NonNullable<CubeQueryV2["rowFilters"]>[number];
export type TopRowsV2 = NonNullable<CubeQueryV2["top"]>;

/** Drops sorting, row filters, top n, cellFormats, calc columns and page refs pointing at removed measures. */
function pruneMeasureRefs(q: CubeQueryV2): CubeQueryV2 {
  const has = (k: string) => q.measures.includes(k);
  const calcs = q.calcs?.filter((c) => has(c.of));
  const calcKeys = new Set((calcs ?? []).map((c) => calcKey(c.of, c.fn)));
  const validCol = (k: string) => has(k) || calcKeys.has(k);
  const sortOk = q.sort && (q.sort.by === "label" || validCol(q.sort.by));

  // Prune Measures page selection if Measures sits in pages
  let dimensions = q.dimensions;
  const mSpec = q.dimensions[MEASURES_DIM];
  if (mSpec?.page?.members) {
    const kept = mSpec.page.members.filter((r) => r.t !== "m" || has(r.k));
    const nextSpec = { ...mSpec };
    if (kept.length) nextSpec.page = { members: kept };
    else delete nextSpec.page;
    dimensions = { ...q.dimensions, [MEASURES_DIM]: nextSpec };
  }

  return tidy({
    ...q,
    dimensions,
    calcs,
    sort: sortOk ? q.sort : undefined,
    rowFilters: q.rowFilters?.filter((f) => f.target === "label" || (f.measure !== undefined && validCol(f.measure))),
    top: q.top && validCol(q.top.measure) ? q.top : undefined,
    cellFormats: q.cellFormats?.filter((cf) => validCol(cf.measure)),
  });
}

/** Click on a measure chip: select it (appended) or deselect it (never the last remaining measure). */
export function toggleMeasure(q: CubeQueryV2, key: string): CubeQueryV2 | Refusal {
  if (q.measures.includes(key)) return removeMeasure(q, key);
  if (q.measures.length >= MAX_MEASURES) {
    return refuse("maxMeasures", `A maximum of ${MAX_MEASURES} measures is allowed.`, { max: MAX_MEASURES });
  }
  return { ...q, measures: [...q.measures, key] };
}

/** Removes one measure from the report (refused if it is the last remaining measure). */
export function removeMeasure(q: CubeQueryV2, key: string): CubeQueryV2 | Refusal {
  if (q.measures.includes(key) && q.measures.length <= 1) {
    return refuse("minOneMeasure", "A report needs at least one measure.");
  }
  return pruneMeasureRefs({ ...q, measures: q.measures.filter((m) => m !== key) });
}

/** "Select this" on a measure header: keep only this measure. */
export function onlyMeasure(q: CubeQueryV2, key: string): CubeQueryV2 {
  const kept = q.measures.filter((m) => m === key);
  if (kept.length === 0) return q;
  return pruneMeasureRefs({ ...q, measures: kept });
}

/** Dragging a selected measure onto another one: it takes that position. */
export function reorderMeasure(q: CubeQueryV2, key: string, target: string): CubeQueryV2 {
  const at = q.measures.indexOf(target);
  if (at < 0 || !q.measures.includes(key) || key === target) return q;
  const rest = q.measures.filter((m) => m !== key);
  return { ...q, measures: [...rest.slice(0, at), key, ...rest.slice(at)] };
}

// ── Header menus of the result table ─────────────────────────────────────────

export type HeaderAction =
  | { type: "toggleCalc"; of: string; fn: CalcFnV2 }
  | { type: "selectMeasure"; key: string }
  | { type: "removeMeasure"; key: string }
  /** `dir: null` = "No ordering". `by` is a measure key, calc column key, or "label". */
  | { type: "order"; by: string; colCoord?: string[]; dir: "asc" | "desc" | null }
  /** `top: null` = "Remove top/bottom". */
  | { type: "top"; top: TopRowsV2 | null }
  | { type: "filterRows"; filter: RowFilterV2 }
  | { type: "clearRowFilter"; measure: string; colCoord?: string[] }
  | { type: "selectMember"; dim: string; member: string; level?: string }
  | { type: "removeMember"; dim: string; member: string; known: Member[]; level?: string }
  | { type: "bookmarkMember"; dim: string; member: string; level?: string }
  | { type: "drillDown"; dim: string; member: string; targetLevel?: string; axis?: "rows" | "columns" }
  | { type: "drillUp"; dim: string; targetLevel?: string; axis?: "rows" | "columns" }
  | { type: "drillAcross"; dim: string; member: string; targetDim: string; axis?: "rows" | "columns"; targetAxis?: "rows" | "columns" }
  | { type: "renameMember"; dim: string; member: string; label: string | null };

function sameCoord(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (!a?.length && !b?.length) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((v, i) => v === b[i]);
}

const sameColumn = (a: { measure?: string; colCoord?: string[] }, measure: string, colCoord?: string[]) =>
  a.measure === measure && sameCoord(a.colCoord, colCoord);

/** The measure row filter set on a column from its header menu, if any. */
export function rowFilterOf(q: CubeQueryV2, measure: string, colCoord?: string[]): RowFilterV2 | undefined {
  return q.rowFilters?.find((f) => f.target === "measure" && sameColumn(f, measure, colCoord));
}

export function hasCalc(q: CubeQueryV2, of: string, fn: CalcFnV2): boolean {
  return (q.calcs ?? []).some((c) => c.of === of && c.fn === fn);
}

export function applyHeaderAction(q: CubeQueryV2, action: HeaderAction, cube?: CubeDef): CubeQueryV2 | Refusal {
  switch (action.type) {
    case "toggleCalc": {
      const calcs = q.calcs ?? [];
      if (hasCalc(q, action.of, action.fn)) {
        return pruneMeasureRefs({ ...q, calcs: calcs.filter((c) => !(c.of === action.of && c.fn === action.fn)) });
      }
      if (calcs.length >= MAX_CALCS) {
        return refuse("maxCalcs", `A maximum of ${MAX_CALCS} calculated columns is allowed.`, { max: MAX_CALCS });
      }
      return { ...q, calcs: [...calcs, { of: action.of, fn: action.fn }] };
    }
    case "selectMeasure":
      return onlyMeasure(q, action.key);
    case "removeMeasure":
      return removeMeasure(q, action.key);
    case "order":
      return tidy({
        ...q,
        sort:
          action.dir === null
            ? undefined
            : {
                by: action.by,
                dir: action.dir,
                ...(action.colCoord?.length ? { colCoord: action.colCoord } : {}),
              },
      });
    case "top":
      return tidy({ ...q, top: action.top ?? undefined });
    case "filterRows": {
      const f = action.filter;
      const filters = q.rowFilters ?? [];
      if (f.target === "measure" && f.measure && filters.some((x) => x.target === "measure" && sameColumn(x, f.measure!, f.colCoord))) {
        return {
          ...q,
          rowFilters: filters.map((x) => (x.target === "measure" && sameColumn(x, f.measure!, f.colCoord) ? f : x)),
        };
      }
      if (filters.length >= MAX_ROW_FILTERS) {
        return refuse("maxRowFilters", `A maximum of ${MAX_ROW_FILTERS} row filters is allowed.`, { max: MAX_ROW_FILTERS });
      }
      return { ...q, rowFilters: [...filters, f] };
    }
    case "clearRowFilter":
      return tidy({
        ...q,
        rowFilters: q.rowFilters?.filter((f) => !(f.target === "measure" && sameColumn(f, action.measure, action.colCoord))),
      });
    case "selectMember": {
      const ref: MemberRef = action.member.startsWith("cm_")
        ? { t: "cm", k: action.member }
        : { t: "m", k: action.member, ...(action.level ? { l: action.level } : {}) };
      return setAxisMembers(q, action.dim, [ref], { level: action.level }, cube);
    }
    case "removeMember": {
      const spec = dimSpec(q, action.dim);
      const currentKeys =
        spec.mode === "members" && spec.members?.length
          ? spec.members
          : action.known.map<MemberRef>((m) =>
              m.key.startsWith("cm_") ? { t: "cm", k: m.key } : { t: "m", k: m.key, ...(action.level ? { l: action.level } : {}) },
            );
      const remaining = currentKeys.filter((r) => !((r.t === "m" || r.t === "cm") && r.k === action.member));
      if (remaining.length === 0) {
        return refuse("lastMember", "The last member cannot be removed. Select other members instead.");
      }
      return setAxisMembers(q, action.dim, remaining, { level: action.level }, cube);
    }
    case "bookmarkMember": {
      const ref: MemberRef = action.member.startsWith("cm_")
        ? { t: "cm", k: action.member }
        : { t: "m", k: action.member, ...(action.level ? { l: action.level } : {}) };
      return addBookmark(q, action.dim, ref, false);
    }
    case "drillDown": {
      if (!cube) return refuse("noCube", "No cube loaded.");
      const res = drillDown(cube, q, action.axis ?? "rows", action.dim, action.member, action.targetLevel);
      return res.ok ? tidy(res.query, cube) : refuse("engineError", res.error);
    }
    case "drillUp": {
      if (!cube) return refuse("noCube", "No cube loaded.");
      const res = drillUp(cube, q, action.axis ?? "rows", action.dim, action.targetLevel);
      return res.ok ? tidy(res.query, cube) : refuse("engineError", res.error);
    }
    case "drillAcross": {
      if (!cube) return refuse("noCube", "No cube loaded.");
      const res = drillAcross(
        cube,
        q,
        action.axis ?? "rows",
        action.dim,
        action.member,
        action.targetDim,
        action.targetAxis,
      );
      return res.ok ? tidy(res.query, cube) : refuse("engineError", res.error);
    }
    case "renameMember":
      return setMemberLabel(q, action.dim, action.member, action.label);
  }
}

// ── Marks on the headers ─────────────────────────────────────────────────────

const OP_SIGN: Record<Exclude<RowFilterOpV2, "between" | "matches" | "notMatches">, string> = {
  gt: ">",
  gte: "≥",
  eq: "=",
  ne: "≠",
  lt: "<",
  lte: "≤",
};

export type NumericRowFilterOp = Exclude<RowFilterOpV2, "matches" | "notMatches">;

/** The numeric operators in the order of the "Filter rows" select. */
export const ROW_FILTER_CHOICES: { op: NumericRowFilterOp; label: string }[] = [
  { op: "gt", label: ">" },
  { op: "gte", label: "≥" },
  { op: "eq", label: "=" },
  { op: "ne", label: "≠" },
  { op: "lt", label: "<" },
  { op: "lte", label: "≤" },
  { op: "between", label: "between" },
];

const plain = new Intl.NumberFormat("de-DE", { maximumFractionDigits: 6 });

/** A row filter as short text: "> 10", "10 – 20", "~ foo". */
export function rowFilterText(f: Pick<RowFilterV2, "op" | "value" | "value2" | "pattern">): string {
  if (f.op === "matches") return `~ ${f.pattern ?? ""}`;
  if (f.op === "notMatches") return `!~ ${f.pattern ?? ""}`;
  const v = f.value ?? 0;
  if (f.op === "between") return `${plain.format(v)} – ${plain.format(f.value2 ?? v)}`;
  return `${OP_SIGN[f.op]} ${plain.format(v)}`;
}

export function topText(top: TopRowsV2): string {
  return `${top.dir === "top" ? "Top" : "Bottom"} ${top.n}`;
}

function colCoordKey(colCoord: readonly string[] | undefined): string | undefined {
  if (!colCoord?.length) return undefined;
  return colCoord.length === 1 ? colCoord[0] : colCoord.join("\u0001");
}

/** The badges of the table headers: which columns limit the rows ("Top 5", "> 10"). */
export function columnMarks(q: CubeQueryV2): Record<string, string> {
  const marks: Record<string, string> = {};
  const add = (measure: string, colCoord: readonly string[] | undefined, text: string) => {
    const key = cubeColumnKey(measure, colCoordKey(colCoord));
    marks[key] = marks[key] ? `${marks[key]} · ${text}` : text;
  };
  if (q.top) add(q.top.measure, q.top.colCoord, topText(q.top));
  for (const f of q.rowFilters ?? []) {
    if (f.target === "measure" && f.measure) add(f.measure, f.colCoord, rowFilterText(f));
  }
  return marks;
}

// ── Report-specific calculated measures ──────────────────────────────────────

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

/** Adds or updates a report-specific calculated measure (supporting v2 formulas & `MeasureFormat`). */
export function saveCalculated(q: CubeQueryV2, cube: CubeDef, measure: CalculatedMeasureV2): CubeQueryV2 | Refusal {
  const own = q.calculated ?? [];
  const exists = own.some((c) => c.key === measure.key);
  if (!exists && own.length >= MAX_CALCULATED) {
    return refuse("maxCalculated", `A maximum of ${MAX_CALCULATED} calculated measures per report is allowed.`, { max: MAX_CALCULATED });
  }
  const calculated = exists ? own.map((c) => (c.key === measure.key ? measure : c)) : [...own, measure];
  const checked = extendCube(cube, { calculated });
  if ("error" in checked) return refuse("invalidFormula", checked.error);
  const next = { ...q, calculated };
  if (exists || q.measures.length >= MAX_MEASURES) return tidy(next, cube);
  return tidy({ ...next, measures: [...q.measures, measure.key] }, cube);
}

/** Deletes a report-specific measure. Refused while another formula uses it or if it is the sole selected measure. */
export function deleteCalculated(q: CubeQueryV2, cube: CubeDef, key: string): CubeQueryV2 | Refusal {
  const calculated = (q.calculated ?? []).filter((c) => c.key !== key);
  const checked = extendCube(cube, { calculated });
  if ("error" in checked) {
    return refuse("stillInUse", `The measure is still in use. ${checked.error}`);
  }
  if (q.measures.includes(key) && q.measures.length <= 1) {
    return refuse("minOneMeasure", "A report needs at least one measure.");
  }
  return pruneMeasureRefs({ ...q, calculated, measures: q.measures.filter((m) => m !== key) });
}

// ── Report-specific calculated dimension members ─────────────────────────────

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
export function saveCalculatedMember(q: CubeQueryV2, cube: CubeDef, cm: CalculatedMemberV2): CubeQueryV2 | Refusal {
  const own = q.calculatedMembers ?? [];
  const exists = own.some((c) => c.dim === cm.dim && c.key === cm.key);
  if (!exists && own.length >= MAX_CALCULATED_MEMBERS) {
    return refuse("maxCalculatedMembers", `A maximum of ${MAX_CALCULATED_MEMBERS} calculated members per report is allowed.`, { max: MAX_CALCULATED_MEMBERS });
  }
  const calculatedMembers = exists
    ? own.map((c) => (c.dim === cm.dim && c.key === cm.key ? cm : c))
    : [...own, cm];
  const candidate = tidy({ ...q, calculatedMembers }, cube);
  const checkQuery = candidate.measures.length ? candidate : { ...candidate, measures: [cube.measures[0]?.key ?? ""] };
  const err = checkQuery.measures[0] ? cubeQueryError(cube, checkQuery) : null;
  if (err) return refuse("invalidFormula", err);
  return candidate;
}

/** Deletes a report-specific calculated member and cleans up axis/bookmark/page references to it. */
export function deleteCalculatedMember(q: CubeQueryV2, cube: CubeDef, dim: string, key: string): CubeQueryV2 | Refusal {
  const calculatedMembers = (q.calculatedMembers ?? []).filter((c) => !(c.dim === dim && c.key === key));
  const dimensions = { ...q.dimensions };
  const spec = dimensions[dim];
  if (spec) {
    const nextSpec = { ...spec };
    if (nextSpec.members) {
      nextSpec.members = nextSpec.members.filter((r) => !(r.t === "cm" && r.k === key));
      if (nextSpec.members.length === 0) {
        nextSpec.mode = "all";
        delete nextSpec.members;
        delete nextSpec.level;
      }
    }
    if (nextSpec.bookmarks) {
      nextSpec.bookmarks = nextSpec.bookmarks.filter((r) => !(r.t === "cm" && r.k === key));
    }
    if (nextSpec.page?.members) {
      const kept = nextSpec.page.members.filter((r) => !(r.t === "cm" && r.k === key));
      if (kept.length) nextSpec.page = { members: kept };
      else delete nextSpec.page;
    }
    dimensions[dim] = nextSpec;
  }
  const candidate = tidy({ ...q, calculatedMembers, dimensions }, cube);
  const checkQuery = candidate.measures.length ? candidate : { ...candidate, measures: [cube.measures[0]?.key ?? ""] };
  const err = checkQuery.measures[0] ? cubeQueryError(cube, checkQuery) : null;
  if (err) return refuse("stillInUse", `The calculated member is still in use. ${err}`);
  return candidate;
}
