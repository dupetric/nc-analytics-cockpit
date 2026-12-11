/**
 * Structured cube query – what the report builder produces and the engine runs.
 *
 * It replaces free MDX text as the primary query format: a small JSON object that
 * is validated against the cube schema, so there is nothing to parse and nothing
 * that could be evaluated. Old reports with an MDX query still work: `fromMdx`
 * maps the parsed MDX subset onto this format.
 *
 * PURE module: importable from client components, server code and scripts.
 */

import { z } from "zod";
import { parseCalcExpr, parseCalculatedMeasures, type ExprNode } from "./expr";
import { ALL_ROWS_DIM, MdxQueryError, type MdxQuery } from "./mdx";
import { compileDimensionCalculatedMembers, type CompiledCalculatedMembers } from "./member-expr";
import type { CubeDef, CubeMeasure } from "./schema";
import { cubeDimension, cubeMeasure } from "./schema";

/** Shared query and result limits (single source of truth across schema, engine and builder). */
export const CUBE_LIMITS = {
  measures: 8,
  rows: 2,
  columns: 1,
  filters: 8,
  filterMembers: 300,
  pages: 8,
  rowFilters: 8,
  calcs: 8,
  calculated: 8,
  calculatedMembers: 16,
  memberLabels: 100,
  limit: 500,
  maxRows: 1000,
  maxColumnMembers: 40,
  maxSpecLen: 12_000,
} as const;

const key = z.string().trim().min(1).max(80);
/** A member of a dimension; "" is not a member (the engine uses it for "all columns"). */
const member = z.string().min(1).max(200);

/** Columns derived from a selected measure after aggregation ("Add calculated" in the builder). */
export const CALC_FNS = ["pctOfTotal", "cumulative", "prev", "prevChange", "prevChangePct"] as const;
export type CalcFn = (typeof CALC_FNS)[number];

export const ROW_FILTER_OPS = ["eq", "ne", "gt", "gte", "lt", "lte", "between"] as const;
export type RowFilterOp = (typeof ROW_FILTER_OPS)[number];

/**
 * Keys of report-specific calculated measures carry a fixed prefix, so they can
 * never collide with a measure an admin adds to the cube later under a plain name.
 */
export const CALCULATED_KEY = /^calc_[a-z0-9_]{1,40}$/;

/**
 * Keys of report-specific calculated dimension members carry a fixed prefix so
 * they can never collide with real data values of the dimension.
 */
export const CALCULATED_MEMBER_KEY = /^cm_[a-z0-9_]{1,40}$/;

/**
 * All keys after `limit` are optional and absent by default: a query stored
 * before they existed parses to the same object and serializes to the same text.
 * Flags only have the non-default value (`showEmpty: true`, `totalRow: false`,
 * `totalColumn: true`); the default is expressed by leaving the key out.
 */
export const cubeQuerySchema = z.object({
  /** Measure keys; with a column dimension every member gets one column per measure. */
  measures: z.array(key).min(1, "Mindestens eine Kennzahl wählen.").max(CUBE_LIMITS.measures),
  /** 0–2 dimensions on the rows; without one the result is a single total row. */
  rows: z.array(key).max(CUBE_LIMITS.rows).default([]),
  /** 0–1 dimension across the columns (cross table). */
  columns: z.array(key).max(CUBE_LIMITS.columns).default([]),
  /** Only facts whose dimension value is one of the members are counted. */
  filters: z
    .array(z.object({ dim: key, members: z.array(z.string().max(200)).min(1).max(CUBE_LIMITS.filterMembers) }))
    .max(CUBE_LIMITS.filters)
    .default([]),
  /**
   * Sort rows by a measure key, the key of a calc column (`calcKey`) or by "label";
   * default is the dimension's own order. `member` picks the column of a cross table;
   * `total: true` sorts by the row total of that measure across all columns.
   */
  sort: z
    .object({
      by: key,
      dir: z.enum(["asc", "desc"]),
      member: member.optional(),
      total: z.literal(true).optional(),
    })
    .optional(),
  /** Keep only the first N rows after sorting. */
  limit: z.number().int().min(1).max(CUBE_LIMITS.limit).optional(),
  /**
   * Dimensions shown as page-filter dropdowns above the result. The selection
   * itself lives in `filters` (a dimension has ONE member selection); a dimension
   * may be on the rows or columns and a page filter at once.
   */
  pages: z.array(key).max(CUBE_LIMITS.pages).optional(),
  /** "Nonempty" switched off: also list members of the row dimension that have no data. */
  showEmpty: z.literal(true).optional(),
  /**
   * Keep only rows whose value of a selected measure or calc column passes (all filters must pass).
   * In a cross table `member` picks the column; without it the row total counts.
   */
  rowFilters: z
    .array(
      z.object({
        measure: key,
        member: member.optional(),
        op: z.enum(ROW_FILTER_OPS),
        value: z.number().finite(),
        /** Upper bound of "between". */
        value2: z.number().finite().optional(),
      }),
    )
    .max(CUBE_LIMITS.rowFilters)
    .optional(),
  /** Keep the n rows with the largest ("top") or smallest ("bottom") value of a selected measure or calc column. */
  top: z
    .object({
      measure: key,
      member: member.optional(),
      n: z.number().int().min(1).max(CUBE_LIMITS.limit),
      dir: z.enum(["top", "bottom"]),
    })
    .optional(),
  /** Extra columns derived from a selected measure; each sits right after that measure. */
  calcs: z.array(z.object({ of: key, fn: z.enum(CALC_FNS) })).max(CUBE_LIMITS.calcs).optional(),
  /** Report-specific calculated measures: formulas over the cube's measures, see `extendCube`. */
  calculated: z
    .array(
      z.object({
        key: z.string().regex(CALCULATED_KEY, "Schlüssel einer berechneten Kennzahl: „calc_“ und danach Kleinbuchstaben, Ziffern oder _."),
        label: z.string().trim().min(1, "Die berechnete Kennzahl braucht einen Namen.").max(60),
        expr: z.string().trim().min(1, "Die Formel fehlt.").max(300),
        unit: z.string().max(12).optional(),
        decimals: z.number().int().min(0).max(4).optional(),
      }),
    )
    .max(CUBE_LIMITS.calculated)
    .optional(),
  /** `false` hides the total row. */
  totalRow: z.literal(false).optional(),
  /** `true` adds a total column to a cross table. */
  totalColumn: z.literal(true).optional(),
  /**
   * Report-specific calculated dimension members: either an aggregate of raw facts
   * (`members`) or an arithmetic formula over `[member]` refs (`expr`).
   */
  calculatedMembers: z
    .array(
      z.object({
        dim: key,
        key: z.string().regex(CALCULATED_MEMBER_KEY, "Schlüssel eines berechneten Mitglieds: „cm_“ und danach Kleinbuchstaben, Ziffern oder _."),
        label: z.string().trim().min(1, "Das berechnete Mitglied braucht einen Namen.").max(60),
        members: z.array(member).min(1).max(100).optional(),
        expr: z.string().trim().min(1).max(300).optional(),
        unit: z.string().max(12).optional(),
        decimals: z.number().int().min(0).max(4).optional(),
      }),
    )
    .max(CUBE_LIMITS.calculatedMembers)
    .optional(),
  /** Report-local display aliases (captions) per dimension key → member key → label. Underlying keys stay stable. */
  memberLabels: z.record(key, z.record(member, z.string().trim().min(1).max(80))).optional(),
});

export type CubeQuery = z.infer<typeof cubeQuerySchema>;
export type RowFilter = NonNullable<CubeQuery["rowFilters"]>[number];
export type TopRows = NonNullable<CubeQuery["top"]>;
export type QueryCalc = NonNullable<CubeQuery["calcs"]>[number];
export type CalculatedMeasure = NonNullable<CubeQuery["calculated"]>[number];
export type CalculatedMember = NonNullable<CubeQuery["calculatedMembers"]>[number];

export const EMPTY_QUERY: CubeQuery = { measures: [], rows: [], columns: [], filters: [] };

/** Column key of a calc column: what `sort.by`, `rowFilters.measure`, `top.measure` and `columnMeta[i].measure` carry. */
export function calcKey(of: string, fn: CalcFn): string {
  return `${of}~${fn}`;
}

/**
 * The cube plus the report-specific calculated measures of a query (`q.calculated`),
 * as ordinary calculated measures of a copy of the cube. Everything that validates
 * or runs a query works on this extended cube, so a report-specific measure behaves
 * exactly like one defined in the data model.
 *
 * Returns a German error instead when a key is already taken, a formula does not
 * parse or names an unknown measure, or the measures refer to each other in a
 * circle. All keys are registered before the first formula is parsed, so a measure
 * may refer to one that is defined after it. Never throws.
 */
export function extendCube(cube: CubeDef, q: Pick<CubeQuery, "calculated">): { cube: CubeDef; ast?: Map<string, ExprNode> } | { error: string } {
  const own = q.calculated ?? [];
  if (own.length === 0) return { cube };
  try {
    const taken = new Set([...cube.measures.map((m) => m.key), ...cube.dimensions.map((d) => d.key)]);
    const seen = new Set<string>();
    for (const c of own) {
      if (!CALCULATED_KEY.test(c.key)) return { error: `Ungültiger Schlüssel „${c.key}“ einer berechneten Kennzahl.` };
      if (!c.label.trim()) return { error: "Die berechnete Kennzahl braucht einen Namen." };
      if (taken.has(c.key)) {
        return { error: `Der Schlüssel „${c.key}“ der berechneten Kennzahl „${c.label}“ ist im Cube „[${cube.id}]“ schon vergeben.` };
      }
      if (seen.has(c.key)) return { error: `Der Schlüssel „${c.key}“ ist für mehrere berechnete Kennzahlen des Reports vergeben.` };
      seen.add(c.key);
    }
    const added: CubeMeasure[] = own.map((c) => ({
      key: c.key,
      label: c.label,
      calculated: c.expr,
      from: c.expr,
      ...(c.unit ? { unit: c.unit } : {}),
      ...(c.decimals !== undefined ? { decimals: c.decimals } : {}),
    }));
    const extended: CubeDef = { ...cube, measures: [...cube.measures, ...added] };
    // formula by formula first, so the message can name the measure it belongs to
    for (const c of own) {
      try {
        parseCalcExpr(c.expr, extended);
      } catch (e) {
        return { error: `Formel der Kennzahl „${c.label}“: ${e instanceof MdxQueryError ? e.message : "Die Formel ist ungültig."}` };
      }
    }
    const ast = parseCalculatedMeasures(extended); // throws on a circle
    return { cube: extended, ast };
  } catch (e) {
    return { error: e instanceof MdxQueryError ? e.message : "Die berechneten Kennzahlen des Reports sind ungültig." };
  }
}

export interface PreparedCubeQuery {
  cube: CubeDef;
  calc: Map<string, ExprNode>;
  calcMembers: Map<string, CompiledCalculatedMembers>;
}

/**
 * Validates a query against `source` and returns the extended cube plus compiled
 * ASTs in a single pass (so the engine does not parse formulas three times).
 * Never throws; returns `{ error }` with a German message on any invalid query.
 */
export function prepareCubeQuery(source: CubeDef, q: CubeQuery): { ok: true; prepared: PreparedCubeQuery } | { ok: false; error: string } {
  try {
    const extended = extendCube(source, q);
    if ("error" in extended) return { ok: false, error: extended.error };
    const cube = extended.cube;

    if (q.measures.length === 0) return { ok: false, error: "Mindestens eine Kennzahl wählen." };
    for (const m of q.measures) {
      if (!cubeMeasure(cube, m)) return { ok: false, error: `Unbekanntes Measure „{Measures.${m}}“ im Cube „[${cube.id}]“.` };
    }

    // Validate & compile calculated dimension members before filter checks (filters may select a cm_* key)
    const calcMembers = new Map<string, CompiledCalculatedMembers>();
    const calcMemberKeysByDim = new Map<string, Set<string>>();
    if (q.calculatedMembers?.length) {
      const byDim = new Map<string, CalculatedMember[]>();
      for (const cm of q.calculatedMembers) {
        const dim = cubeDimension(cube, cm.dim);
        if (!dim) return { ok: false, error: `Unbekannte Dimension „[${cm.dim}]“ im berechneten Mitglied „${cm.label}“.` };
        if (!CALCULATED_MEMBER_KEY.test(cm.key)) return { ok: false, error: `Ungültiger Schlüssel „${cm.key}“ eines berechneten Mitglieds.` };
        const list = byDim.get(cm.dim) ?? [];
        list.push(cm);
        byDim.set(cm.dim, list);
      }
      for (const [dimKey, items] of byDim) {
        const dim = cubeDimension(cube, dimKey)!;
        try {
          calcMembers.set(dimKey, compileDimensionCalculatedMembers(dim, items));
          calcMemberKeysByDim.set(dimKey, new Set(items.map((x) => x.key)));
        } catch (e) {
          return { ok: false, error: e instanceof MdxQueryError ? e.message : "Die berechneten Mitglieder sind ungültig." };
        }
      }
    }

    const used = new Set<string>();
    for (const d of [...q.rows, ...q.columns]) {
      const dim = cubeDimension(cube, d);
      if (!dim) return { ok: false, error: `Unbekannte Dimension „[${d}]“ im Cube „[${cube.id}]“.` };
      if (used.has(d)) return { ok: false, error: `Die Dimension „${dim.label}“ ist doppelt verwendet.` };
      used.add(d);
    }
    for (const f of q.filters) {
      const dim = cubeDimension(cube, f.dim);
      if (!dim) return { ok: false, error: `Unbekannte Dimension „[${f.dim}]“ im WHERE.` };
      if (dim.members) {
        const cmKeys = calcMemberKeysByDim.get(dim.key);
        const unknown = f.members.find((m) => !dim.members!.includes(m) && !cmKeys?.has(m));
        if (unknown !== undefined) return { ok: false, error: `Unbekanntes Mitglied „[${dim.key}].[${unknown}]“.` };
      }
    }
    const pages = new Set<string>();
    for (const p of q.pages ?? []) {
      const dim = cubeDimension(cube, p);
      if (!dim) return { ok: false, error: `Unbekannte Dimension „[${p}]“ in den Seitenfiltern.` };
      if (pages.has(p)) return { ok: false, error: `Die Dimension „${dim.label}“ ist doppelt in den Seitenfiltern.` };
      pages.add(p);
    }

    if (q.memberLabels) {
      let count = 0;
      for (const [dimKey, map] of Object.entries(q.memberLabels)) {
        if (!cubeDimension(cube, dimKey)) {
          return { ok: false, error: `Unbekannte Dimension „[${dimKey}]“ in den Mitglieder-Beschriftungen.` };
        }
        count += Object.keys(map).length;
      }
      if (count > CUBE_LIMITS.memberLabels) {
        return { ok: false, error: `Maximal ${CUBE_LIMITS.memberLabels} eigene Mitglieder-Beschriftungen sind erlaubt.` };
      }
    }

    const crossTable = q.columns.length > 0;
    const calcKeys = new Set<string>();
    for (const c of q.calcs ?? []) {
      if (!q.measures.includes(c.of)) return { ok: false, error: `Eine berechnete Spalte bezieht sich auf die nicht gewählte Kennzahl „${c.of}“.` };
      const k = calcKey(c.of, c.fn);
      if (calcKeys.has(k)) return { ok: false, error: `Die berechnete Spalte „${k}“ ist doppelt.` };
      calcKeys.add(k);
    }
    if (q.sort) {
      if (q.sort.by !== "label" && !q.measures.includes(q.sort.by) && !calcKeys.has(q.sort.by)) {
        return { ok: false, error: "Sortiert werden kann nur nach einer gewählten Kennzahl." };
      }
      if (q.sort.member !== undefined && !crossTable) {
        return { ok: false, error: "Die Sortierung nach einer Spalte braucht eine Spalten-Dimension." };
      }
      if (q.sort.total) {
        if (!crossTable) return { ok: false, error: "Die Sortierung nach der Summenspalte braucht eine Spalten-Dimension." };
        if (q.sort.member !== undefined) return { ok: false, error: "Sortierung nach Spalte und Summenspalte schließen sich aus." };
        if (!q.measures.includes(q.sort.by)) return { ok: false, error: "Die Summenspalte kann nur nach einer gewählten Kennzahl sortiert werden." };
      }
    }
    for (const f of q.rowFilters ?? []) {
      if (!q.measures.includes(f.measure) && !calcKeys.has(f.measure)) {
        return { ok: false, error: `Ein Zeilenfilter bezieht sich auf die nicht gewählte Kennzahl „${f.measure}“.` };
      }
      if (f.op === "between" && f.value2 === undefined) return { ok: false, error: "Der Zeilenfilter „zwischen“ braucht zwei Werte." };
      if (f.member !== undefined && !crossTable) return { ok: false, error: "Ein Zeilenfilter auf eine Spalte braucht eine Spalten-Dimension." };
    }
    if (q.top) {
      if (!q.measures.includes(q.top.measure) && !calcKeys.has(q.top.measure)) {
        return { ok: false, error: `Die Auswahl der obersten/untersten Zeilen bezieht sich auf die nicht gewählte Kennzahl „${q.top.measure}“.` };
      }
      if (q.top.member !== undefined && !crossTable) {
        return { ok: false, error: "Die Auswahl der obersten/untersten Zeilen nach einer Spalte braucht eine Spalten-Dimension." };
      }
    }

    const calc = extended.ast ?? parseCalculatedMeasures(cube);
    return { ok: true, prepared: { cube, calc, calcMembers } };
  } catch (e) {
    return { ok: false, error: e instanceof MdxQueryError ? e.message : "Ungültige Abfrage." };
  }
}

/**
 * German message when the query does not fit the cube, or null. The cube is
 * extended by the report-specific measures first, so they count as measures in
 * every check. Never throws: the publish guard and the builder call it with
 * whatever a stored report contains.
 */
export function cubeQueryError(cube: CubeDef, q: CubeQuery): string | null {
  const res = prepareCubeQuery(cube, q);
  return res.ok ? null : res.error;
}

/** More selected members than this are counted instead of listed in `pageFilterLine`. */
const PAGE_LINE_MEMBERS = 4;

/**
 * The page-filter selection of a query as one line of text for a finished report,
 * e.g. "Team: Team Basic · Queue: alle" – there the dropdowns of the editor are
 * not interactive, so the reader must be told what the numbers are limited to.
 *
 * Lists the same dimensions the editor shows as page-filter buttons: `pages` in
 * their order, then every filter on a dimension that is neither a page filter nor
 * on the rows or columns (reports stored before `pages` existed). A filter on a
 * row or column dimension is that axis' member selection and visible in the result
 * itself. Undefined when there is nothing to say. Never throws.
 */
export function pageFilterLine(cube: CubeDef, q: CubeQuery): string | undefined {
  const pages = q.pages ?? [];
  const onAxis = new Set([...q.rows, ...q.columns]);
  const keys = [...pages, ...q.filters.map((f) => f.dim).filter((d) => !pages.includes(d) && !onAxis.has(d))];
  const parts: string[] = [];
  for (const k of new Set(keys)) {
    const dim = cubeDimension(cube, k);
    if (!dim) continue;
    // Match engine semantics when multiple filter entries exist for the same dimension: intersect them
    const matching = q.filters.filter((f) => f.dim === k);
    let selected: string[] = [];
    if (matching.length === 1) {
      selected = matching[0].members;
    } else if (matching.length > 1) {
      selected = matching[0].members.filter((m) => matching.slice(1).every((f) => f.members.includes(m)));
    }
    const labelOf = (m: string) =>
      q.memberLabels?.[k]?.[m] ??
      q.calculatedMembers?.find((cm) => cm.dim === k && cm.key === m)?.label ??
      dim.memberLabels?.[m] ??
      m;
    const labels = selected.map(labelOf);
    const selection =
      labels.length === 0
        ? "alle"
        : labels.length <= PAGE_LINE_MEMBERS
          ? labels.join(", ")
          : `${labels.slice(0, PAGE_LINE_MEMBERS - 1).join(", ")} und ${labels.length - (PAGE_LINE_MEMBERS - 1)} weitere`;
    // by its own label, like the header of the same field in the table (see `cubeField`)
    parts.push(`${dim.label}: ${selection}`);
  }
  return parts.length ? parts.join(" · ") : undefined;
}

/** Parses untrusted input (API body, stored report) into a query, or a German error. */
export function parseCubeQuery(input: unknown): { ok: true; query: CubeQuery } | { ok: false; error: string } {
  const parsed = cubeQuerySchema.safeParse(input);
  if (parsed.success) return { ok: true, query: parsed.data };
  return { ok: false, error: parsed.error.issues[0]?.message ?? "Ungültige Abfrage." };
}

/** Maps the parsed MDX subset (old reports, "Quelltext" tab) onto a structured query. */
export function fromMdx(q: MdxQuery): CubeQuery {
  const filters: CubeQuery["filters"] = [];
  const rows: string[] = [];
  if (q.rows.dim !== ALL_ROWS_DIM) {
    rows.push(q.rows.dim);
    if (!q.rows.all && q.rows.members?.length) filters.push({ dim: q.rows.dim, members: q.rows.members });
  }
  if (q.where) filters.push({ dim: q.where.dim, members: [q.where.member] });
  return { measures: q.measures, rows, columns: [], filters };
}

/**
 * The query as the value of the `spec` attribute of `<QueryCube … />`. Characters
 * that could end the attribute or the tag are written as JSON escapes, so the text
 * stays valid JSON and a single well-formed attribute.
 *
 * The text is also the key of the result on a report page (`resultKey`), so it is
 * stable: keys up to `limit` are written exactly as before the later keys existed,
 * and those are only written when they differ from the default, in a fixed order.
 */
export function querySpec(q: CubeQuery): string {
  const lean: Record<string, unknown> = { measures: q.measures };
  if (q.rows.length) lean.rows = q.rows;
  if (q.columns.length) lean.columns = q.columns;
  if (q.filters.length) lean.filters = q.filters;
  if (q.sort) {
    lean.sort = {
      by: q.sort.by,
      dir: q.sort.dir,
      ...(q.sort.member !== undefined ? { member: q.sort.member } : {}),
      ...(q.sort.total ? { total: true } : {}),
    };
  }
  if (q.limit) lean.limit = q.limit;
  if (q.pages?.length) lean.pages = q.pages;
  if (q.showEmpty) lean.showEmpty = true;
  if (q.rowFilters?.length) {
    lean.rowFilters = q.rowFilters.map((f) => ({
      measure: f.measure,
      ...(f.member !== undefined ? { member: f.member } : {}),
      op: f.op,
      value: f.value,
      ...(f.value2 !== undefined ? { value2: f.value2 } : {}),
    }));
  }
  if (q.top) lean.top = { measure: q.top.measure, ...(q.top.member !== undefined ? { member: q.top.member } : {}), n: q.top.n, dir: q.top.dir };
  if (q.calcs?.length) lean.calcs = q.calcs.map((c) => ({ of: c.of, fn: c.fn }));
  if (q.calculated?.length) {
    lean.calculated = q.calculated.map((c) => ({
      key: c.key,
      label: c.label,
      expr: c.expr,
      ...(c.unit !== undefined ? { unit: c.unit } : {}),
      ...(c.decimals !== undefined ? { decimals: c.decimals } : {}),
    }));
  }
  if (q.totalRow === false) lean.totalRow = false;
  if (q.totalColumn) lean.totalColumn = true;
  if (q.calculatedMembers?.length) {
    lean.calculatedMembers = q.calculatedMembers.map((cm) => ({
      dim: cm.dim,
      key: cm.key,
      label: cm.label,
      ...(cm.members?.length ? { members: cm.members } : {}),
      ...(cm.expr !== undefined ? { expr: cm.expr } : {}),
      ...(cm.unit !== undefined ? { unit: cm.unit } : {}),
      ...(cm.decimals !== undefined ? { decimals: cm.decimals } : {}),
    }));
  }
  if (q.memberLabels) {
    const clean: Record<string, Record<string, string>> = {};
    for (const [dimKey, map] of Object.entries(q.memberLabels)) {
      const entries = Object.entries(map).filter(([, label]) => label.trim() !== "");
      if (entries.length) clean[dimKey] = Object.fromEntries(entries);
    }
    if (Object.keys(clean).length) lean.memberLabels = clean;
  }
  return JSON.stringify(lean).replace(/[<>'&`]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}

export function parseQuerySpec(spec: string): { ok: true; query: CubeQuery } | { ok: false; error: string } {
  if (spec.length > CUBE_LIMITS.maxSpecLen) return { ok: false, error: "Die Abfrage ist zu lang." };
  let raw: unknown;
  try {
    raw = JSON.parse(spec);
  } catch {
    return { ok: false, error: "Die Abfrage (spec) ist kein gültiges JSON." };
  }
  return parseCubeQuery(raw);
}

/** Key of one `<QueryCube … />` in the result map a report page hands to its widgets. */
export function resultKey(cube: string, spec: string | undefined, query: string | undefined): string {
  return `${cube}${spec ? "s:" + spec : "q:" + (query ?? "")}`;
}
