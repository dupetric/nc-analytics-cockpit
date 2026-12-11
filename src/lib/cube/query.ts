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
import { compileDimensionCalculatedMembers, type CalculatedMemberSpec, type CompiledCalculatedMembers } from "./member-expr";
import type { CubeDef, CubeLevel, CubeLogicalDimension, CubeMeasure } from "./schema";
import {
  ALL_MEMBER_KEY,
  CALCULATED_KEY,
  CALCULATED_MEMBER_KEY,
  cubeDimension,
  cubeLogicalDimensions,
  cubeMeasure,
  hierarchyOf,
  logicalDimension,
  MEASURE_FORMAT_KINDS,
  MEASURES_DIM,
  NONE_MEMBER_KEY,
  NONE_MEMBER_LABEL,
  TIME_DIM_KEY,
} from "./schema";
import { parseIsoDay, RELATIVE_TIME_IDS, RELATIVE_TIME_PRESETS, type RelativeTimeId } from "./time";
import { isCubeQueryV2, upgradeQuery } from "./upgrade";

export {
  ALL_MEMBER_KEY,
  CALCULATED_KEY,
  CALCULATED_MEMBER_KEY,
  isCubeQueryV2,
  MEASURES_DIM,
  NONE_MEMBER_KEY,
  RELATIVE_TIME_IDS,
  TIME_DIM_KEY,
  type RelativeTimeId,
};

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
  /** Extended limits for CubeQuery v2 (multi-dim axes, hierarchies, formulas, formatting). */
  v2: {
    measures: 12,
    axisDims: 4,
    totalPlacedDims: 8,
    pages: 8,
    maxRows: 1000,
    maxColumnTuples: 80,
    maxCells: 40_000,
    maxExpanded: 200,
    maxBookmarks: 50,
    calcs: 12,
    calculated: 16,
    calculatedMembers: 16,
    maxExprLen: 500,
    maxAstDepth: 16,
    maxTupleLookups: 50_000,
    maxCellFormats: 20,
    maxFormatRulesPerCol: 10,
    maxRegexLen: 80,
    maxSpecLen: 24_000,
  },
} as const;

const key = z.string().trim().min(1).max(80);
/** A member of a dimension; "" is not a member (the engine uses it for "all columns"). */
const member = z.string().min(1).max(200);

/** Columns derived from a selected measure after aggregation ("Add calculated" in the builder). */
export const CALC_FNS = ["pctOfTotal", "cumulative", "prev", "prevChange", "prevChangePct"] as const;
export type CalcFn = (typeof CALC_FNS)[number];

export const ROW_FILTER_OPS = ["eq", "ne", "gt", "gte", "lt", "lte", "between"] as const;
export type RowFilterOp = (typeof ROW_FILTER_OPS)[number];

const CALC_FN_SET: ReadonlySet<string> = new Set(CALC_FNS);

/** Type guard for v1 `CalcFn` values (used by the v1 builder header menu). */
export function isCalcFn(fn: string): fn is CalcFn {
  return CALC_FN_SET.has(fn);
}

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
export type CubeQueryV1 = CubeQuery;
export const cubeQueryV1Schema = cubeQuerySchema;
export type RowFilter = NonNullable<CubeQuery["rowFilters"]>[number];
export type TopRows = NonNullable<CubeQuery["top"]>;
export type QueryCalc = NonNullable<CubeQuery["calcs"]>[number];
export type CalculatedMeasure = NonNullable<CubeQuery["calculated"]>[number];
export type CalculatedMember = NonNullable<CubeQuery["calculatedMembers"]>[number];

// ── Query model v2 (eazyBI-aligned: multi-dim axes, movable Measures, hierarchies) ──

export const CALC_FNS_V2 = [
  "pctOfTotal",
  "cumulative",
  "prev",
  "prevChange",
  "prevChangePct",
  "monthAgo",
  "monthAgoChange",
  "monthAgoChangePct",
  "yearAgo",
  "yearAgoChange",
  "yearAgoChangePct",
  "statAvg",
  "statMedian",
  "statMin",
  "statMax",
  "linearTrend",
  "emptyAsZero",
] as const;
export type CalcFnV2 = (typeof CALC_FNS_V2)[number];

export const ROW_FILTER_OPS_V2 = [
  "eq",
  "ne",
  "gt",
  "gte",
  "lt",
  "lte",
  "between",
  "matches",
  "notMatches",
] as const;
export type RowFilterOpV2 = (typeof ROW_FILTER_OPS_V2)[number];

export const FORMAT_TONES = ["good", "warn", "bad", "accent", "muted", "bold"] as const;
export type FormatTone = (typeof FORMAT_TONES)[number];

const MAX_REGEX_QUANTIFIER = 50;
const MAX_REGEX_DEPTH = 6;

/**
 * Validates that a user-supplied regex for `matches`/`notMatches` is syntactically
 * valid and free of catastrophic backtracking (ReDoS): rejects excessive length,
 * lookarounds, backreferences, deep nesting, oversized `{m,n}` bounds, nested
 * quantifiers such as `(a+)+` or `(a*)*b`, and repeated alternations `(a|aa)+`.
 */
export function isSafeRegexPattern(pattern: string): boolean {
  if (pattern.length === 0 || pattern.length > CUBE_LIMITS.v2.maxRegexLen) return false;
  try {
    new RegExp(pattern, "i");
  } catch {
    return false;
  }

  type GroupFrame = { hasQuantifier: boolean; hasAlternation: boolean };
  const stack: GroupFrame[] = [{ hasQuantifier: false, hasAlternation: false }];
  let inClass = false;
  let lastWasQuantifier = false;

  const parseBraceQuantifier = (start: number): { end: number; repeating: boolean } | null => {
    const slice = pattern.slice(start);
    const m = /^\{(\d+)(?:,(\d*))?\}/.exec(slice);
    if (!m) return null;
    const min = Number(m[1]);
    const hasComma = m[0].includes(",");
    const maxStr = m[2];
    const max = !hasComma ? min : maxStr === "" || maxStr === undefined ? Infinity : Number(maxStr);
    if (min > MAX_REGEX_QUANTIFIER || (Number.isFinite(max) && max > MAX_REGEX_QUANTIFIER)) {
      return { end: -1, repeating: true };
    }
    let end = start + m[0].length;
    if (pattern[end] === "?") end++;
    return { end, repeating: max > 1 };
  };

  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === undefined) break;

    if (ch === "\\") {
      const next = pattern[i + 1];
      if (next === undefined) return false;
      if (!inClass && ((next >= "1" && next <= "9") || next === "k")) return false;
      i += 2;
      lastWasQuantifier = false;
      continue;
    }

    if (inClass) {
      if (ch === "]") inClass = false;
      i++;
      continue;
    }

    if (ch === "[") {
      inClass = true;
      lastWasQuantifier = false;
      i++;
      continue;
    }

    if (ch === "(") {
      if (pattern[i + 1] === "?") {
        const after = pattern[i + 2];
        if (after === "=" || after === "!" || (after === "<" && (pattern[i + 3] === "=" || pattern[i + 3] === "!"))) {
          return false;
        }
      }
      if (stack.length > MAX_REGEX_DEPTH) return false;
      stack.push({ hasQuantifier: false, hasAlternation: false });
      lastWasQuantifier = false;
      i++;
      continue;
    }

    if (ch === ")") {
      if (stack.length <= 1) return false;
      const frame = stack.pop();
      const parent = stack[stack.length - 1];
      if (!frame || !parent) return false;
      i++;
      const next = pattern[i];
      let groupRepeated = false;
      if (next === "*" || next === "+") {
        groupRepeated = true;
        i++;
        if (pattern[i] === "?") i++;
        lastWasQuantifier = true;
      } else if (next === "?") {
        i++;
        if (pattern[i] === "?") i++;
        lastWasQuantifier = true;
      } else if (next === "{") {
        const q = parseBraceQuantifier(i);
        if (q) {
          if (q.end < 0) return false;
          groupRepeated = q.repeating;
          i = q.end;
          lastWasQuantifier = true;
        }
      } else {
        lastWasQuantifier = false;
      }
      if (groupRepeated && (frame.hasQuantifier || frame.hasAlternation)) return false;
      if (groupRepeated || frame.hasQuantifier) parent.hasQuantifier = true;
      continue;
    }

    if (ch === "|") {
      const top = stack[stack.length - 1];
      if (top) top.hasAlternation = true;
      lastWasQuantifier = false;
      i++;
      continue;
    }

    if (ch === "*" || ch === "+") {
      if (lastWasQuantifier) return false;
      const top = stack[stack.length - 1];
      if (top) top.hasQuantifier = true;
      lastWasQuantifier = true;
      i++;
      if (pattern[i] === "?") i++;
      continue;
    }

    if (ch === "?") {
      if (lastWasQuantifier) return false;
      lastWasQuantifier = true;
      i++;
      if (pattern[i] === "?") i++;
      continue;
    }

    if (ch === "{") {
      const q = parseBraceQuantifier(i);
      if (q) {
        if (q.end < 0 || lastWasQuantifier) return false;
        if (q.repeating) {
          const top = stack[stack.length - 1];
          if (top) top.hasQuantifier = true;
        }
        lastWasQuantifier = true;
        i = q.end;
        continue;
      }
    }

    lastWasQuantifier = false;
    i++;
  }

  return !inClass && stack.length === 1;
}

/** Reference to a single member chip in a dimension (combinable additively). */
export const memberRefSchema = z.discriminatedUnion("t", [
  z.object({ t: z.literal("all") }),
  z.object({ t: z.literal("m"), k: z.string().min(1).max(200), l: z.string().max(80).optional() }),
  z.object({ t: z.literal("cm"), k: z.string().regex(CALCULATED_MEMBER_KEY, "Ungültiger Schlüssel eines berechneten Mitglieds.") }),
  z.object({ t: z.literal("rel"), id: z.enum(RELATIVE_TIME_IDS) }),
]);
export type MemberRef = z.infer<typeof memberRefSchema>;

/** Structured date boundary for "Filter time" (exact calendar date or relative to today). */
export const timeBoundSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("exact"),
    day: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, "Ungültiges Datum im Zeitfilter.")
      .refine((d) => parseIsoDay(d) !== null, "Ungültiges Datum im Zeitfilter."),
  }),
  z.object({
    kind: z.literal("relative"),
    offset: z.number().int().min(-3650, "Zeitversatz zu groß.").max(3650, "Zeitversatz zu groß."),
    unit: z.enum(["day", "week", "month", "quarter", "year"]),
  }),
]);
export type TimeBoundSchema = z.infer<typeof timeBoundSchema>;

/** State of ONE logical dimension (axis selection + optional independent page filter selection). */
export const dimensionSpecSchema = z.object({
  /** Selected hierarchy key (default hierarchy may be omitted, e.g. "weekly" for Time). */
  hierarchy: z.string().trim().min(1).max(40).optional(),
  /** How axis members are determined: All member, full level, or individual chips. */
  mode: z.enum(["all", "level", "members"]).default("all"),
  /** Active level key when `mode === "level"` (or level hint for members). */
  level: z.string().trim().min(1).max(80).optional(),
  /** Individual selected member chips when `mode === "members"`. */
  members: z
    .array(memberRefSchema)
    .max(CUBE_LIMITS.filterMembers, `Maximal ${CUBE_LIMITS.filterMembers} einzelne Mitglieder pro Dimension erlaubt.`)
    .optional(),
  /** "Drill into or expand": drill all selected members down to this level. */
  drilledLevel: z.string().trim().min(1).max(80).optional(),
  /** Hierarchy paths expanded inline via `+` in the table (e.g. `["__ALL__", "Jahr:2026"]`). */
  expanded: z
    .array(z.string().min(1).max(240))
    .max(CUBE_LIMITS.v2.maxExpanded, `Maximal ${CUBE_LIMITS.v2.maxExpanded} aufgeklappte Elemente pro Dimension erlaubt.`)
    .optional(),
  /** Expanded parents whose own row was deselected (children remain visible). */
  hiddenParents: z
    .array(z.string().min(1).max(240))
    .max(CUBE_LIMITS.v2.maxExpanded, `Maximal ${CUBE_LIMITS.v2.maxExpanded} aufgeklappte Elemente pro Dimension erlaubt.`)
    .optional(),
  /** "Expand all" active for this dimension. */
  expandAll: z.literal(true).optional(),
  /** Bookmarked chips shown in the card even when deselected. */
  bookmarks: z
    .array(memberRefSchema)
    .max(CUBE_LIMITS.v2.maxBookmarks, `Maximal ${CUBE_LIMITS.v2.maxBookmarks} Lesezeichen pro Dimension erlaubt.`)
    .optional(),
  /** Independent page-filter selection (absent = All; empty array = impossible/empty intersection). */
  page: z
    .object({
      members: z
        .array(memberRefSchema)
        .max(CUBE_LIMITS.filterMembers, `Maximal ${CUBE_LIMITS.filterMembers} einzelne Mitglieder pro Dimension erlaubt.`),
    })
    .optional(),
  /** Time dimension only: inclusive "Filter time" date range. */
  timeFilter: z
    .object({
      from: timeBoundSchema.optional(),
      to: timeBoundSchema.optional(),
    })
    .optional(),
});
export type DimensionSpec = z.infer<typeof dimensionSpecSchema>;

/** One slot on Rows or Columns: logical dimension (or `"Measures"`), optional `fixedLevel` (v1 bridge). */
export const axisEntrySchema = z.object({
  dim: z.string().trim().min(1).max(80),
  fixedLevel: z.string().trim().min(1).max(80).optional(),
});
export type AxisEntry = z.infer<typeof axisEntrySchema>;

/** Formatting preset of a calculated measure. */
export const measureFormatSchema = z.object({
  kind: z.enum(MEASURE_FORMAT_KINDS),
  decimals: z.number().int().min(0).max(4).optional(),
  unit: z.string().max(12).optional(),
});
export type MeasureFormat = z.infer<typeof measureFormatSchema>;

/** Conditional cell formatting rule (first match wins, theme tokens only). */
export const cellFormatRuleSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("range"), min: z.number().finite().optional(), max: z.number().finite().optional(), tone: z.enum(FORMAT_TONES) }),
  z.object({ kind: z.literal("exact"), value: z.number().finite(), tone: z.enum(FORMAT_TONES) }),
  z.object({ kind: z.literal("topBottom"), dir: z.enum(["top", "bottom"]), n: z.number().int().min(1).max(100), tone: z.enum(FORMAT_TONES) }),
  z.object({ kind: z.literal("heatmap"), lowTone: z.enum(FORMAT_TONES), highTone: z.enum(FORMAT_TONES) }),
]);
export type CellFormatRule = z.infer<typeof cellFormatRuleSchema>;

const rowFilterV2Schema = z
  .object({
    target: z.enum(["measure", "label"]).default("measure"),
    measure: key.optional(),
    colCoord: z.array(member).max(CUBE_LIMITS.v2.axisDims, `Maximal ${CUBE_LIMITS.v2.axisDims} Dimensionen pro Achse erlaubt.`).optional(),
    op: z.enum(ROW_FILTER_OPS_V2),
    value: z.number().finite().optional(),
    value2: z.number().finite().optional(),
    pattern: z
      .string()
      .min(1, "Suchmuster fehlt.")
      .max(CUBE_LIMITS.v2.maxRegexLen, "Suchmuster zu lang oder unzulässig komplex.")
      .refine(isSafeRegexPattern, "Suchmuster zu lang oder unzulässig komplex.")
      .optional(),
  })
  .superRefine((f, ctx) => {
    const isText = f.op === "matches" || f.op === "notMatches";
    if (isText) {
      if (f.pattern === undefined) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Der Textfilter braucht ein Suchmuster.", path: ["pattern"] });
      }
      return;
    }
    if (f.value === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Der Zeilenfilter braucht einen Vergleichswert.", path: ["value"] });
    }
    if (f.op === "between" && f.value2 === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Der Zeilenfilter „zwischen“ braucht zwei Werte.", path: ["value2"] });
    }
    if (f.target === "measure" && f.measure === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Der Zeilenfilter braucht eine Kennzahl.", path: ["measure"] });
    }
  });

export const cubeQueryV2Schema = z
  .object({
    v: z.literal(2),
    measures: z
      .array(key)
      .min(1, "Mindestens eine Kennzahl wählen.")
      .max(CUBE_LIMITS.v2.measures, `Maximal ${CUBE_LIMITS.v2.measures} Kennzahlen gleichzeitig erlaubt.`),
    rows: z
      .array(axisEntrySchema)
      .max(CUBE_LIMITS.v2.axisDims, `Maximal ${CUBE_LIMITS.v2.axisDims} Dimensionen pro Achse erlaubt.`)
      .default([]),
    columns: z
      .array(axisEntrySchema)
      .max(CUBE_LIMITS.v2.axisDims, `Maximal ${CUBE_LIMITS.v2.axisDims} Dimensionen pro Achse erlaubt.`)
      .default([{ dim: MEASURES_DIM }]),
    pages: z
      .array(key)
      .max(CUBE_LIMITS.v2.pages, `Maximal ${CUBE_LIMITS.v2.pages} Seitenfilter gleichzeitig erlaubt.`)
      .optional(),
    dimensions: z.record(key, dimensionSpecSchema).default({}),
    nonEmpty: z.object({ rows: z.boolean().optional(), pages: z.boolean().optional() }).optional(),
    hideEmpty: z.object({ rows: z.boolean().optional(), columns: z.boolean().optional() }).optional(),
    totals: z.object({ rows: z.boolean().optional(), columns: z.boolean().optional() }).optional(),
    rowFilters: z
      .array(rowFilterV2Schema)
      .max(CUBE_LIMITS.rowFilters, `Maximal ${CUBE_LIMITS.rowFilters} Zeilenfilter gleichzeitig erlaubt.`)
      .optional(),
    top: z
      .object({
        measure: key,
        colCoord: z.array(member).max(CUBE_LIMITS.v2.axisDims, `Maximal ${CUBE_LIMITS.v2.axisDims} Dimensionen pro Achse erlaubt.`).optional(),
        n: z
          .number()
          .int()
          .min(1, "Mindestens 1 Zeile für Top/Bottom N.")
          .max(CUBE_LIMITS.limit, `Maximal ${CUBE_LIMITS.limit} Zeilen für Top/Bottom N erlaubt.`),
        dir: z.enum(["top", "bottom"]),
        others: z.boolean().optional(),
      })
      .optional(),
    sort: z
      .object({
        by: key,
        dir: z.enum(["asc", "desc"]),
        colCoord: z.array(member).max(CUBE_LIMITS.v2.axisDims, `Maximal ${CUBE_LIMITS.v2.axisDims} Dimensionen pro Achse erlaubt.`).optional(),
        total: z.literal(true).optional(),
      })
      .optional(),
    limit: z
      .number()
      .int()
      .min(1, "Mindestens 1 Zeile als Limit.")
      .max(CUBE_LIMITS.limit, `Maximal ${CUBE_LIMITS.limit} Zeilen als Limit erlaubt.`)
      .optional(),
    calcs: z
      .array(
        z.object({
          of: key,
          fn: z.enum(CALC_FNS_V2),
          scope: z.enum(["visible", "dimension"]).optional(),
        }),
      )
      .max(CUBE_LIMITS.v2.calcs, `Maximal ${CUBE_LIMITS.v2.calcs} berechnete Spalten erlaubt.`)
      .optional(),
    calculated: z
      .array(
        z.object({
          key: z.string().regex(CALCULATED_KEY, "Schlüssel einer berechneten Kennzahl: „calc_“ und danach Kleinbuchstaben, Ziffern oder _."),
          label: z.string().trim().min(1, "Die berechnete Kennzahl braucht einen Namen.").max(60),
          expr: z
            .string()
            .trim()
            .min(1, "Die Formel fehlt.")
            .max(CUBE_LIMITS.v2.maxExprLen, `Formel zu lang (maximal ${CUBE_LIMITS.v2.maxExprLen} Zeichen).`),
          unit: z.string().max(12).optional(),
          decimals: z.number().int().min(0).max(4).optional(),
          format: measureFormatSchema.optional(),
        }),
      )
      .max(CUBE_LIMITS.v2.calculated, `Maximal ${CUBE_LIMITS.v2.calculated} berechnete Kennzahlen erlaubt.`)
      .optional(),
    calculatedMembers: z
      .array(
        z.object({
          dim: key,
          hierarchy: z.string().trim().min(1).max(40).optional(),
          key: z.string().regex(CALCULATED_MEMBER_KEY, "Schlüssel eines berechneten Mitglieds: „cm_“ und danach Kleinbuchstaben, Ziffern oder _."),
          label: z.string().trim().min(1, "Das berechnete Mitglied braucht einen Namen.").max(60),
          members: z.array(member).min(1).max(100).optional(),
          expr: z
            .string()
            .trim()
            .min(1, "Die Formel fehlt.")
            .max(CUBE_LIMITS.v2.maxExprLen, `Formel zu lang (maximal ${CUBE_LIMITS.v2.maxExprLen} Zeichen).`)
            .optional(),
          unit: z.string().max(12).optional(),
          decimals: z.number().int().min(0).max(4).optional(),
        }),
      )
      .max(CUBE_LIMITS.v2.calculatedMembers, `Maximal ${CUBE_LIMITS.v2.calculatedMembers} berechnete Mitglieder erlaubt.`)
      .optional(),
    memberLabels: z.record(key, z.record(member, z.string().trim().min(1).max(80))).optional(),
    cellFormats: z
      .array(
        z.object({
          measure: key,
          colCoord: z.array(member).max(CUBE_LIMITS.v2.axisDims, `Maximal ${CUBE_LIMITS.v2.axisDims} Dimensionen pro Achse erlaubt.`).optional(),
          rules: z
            .array(cellFormatRuleSchema)
            .min(1, "Mindestens eine Formatierungsregel angeben.")
            .max(CUBE_LIMITS.v2.maxFormatRulesPerCol, `Maximal ${CUBE_LIMITS.v2.maxFormatRulesPerCol} Formatierungsregeln pro Spalte erlaubt.`),
        }),
      )
      .max(CUBE_LIMITS.v2.maxCellFormats, `Maximal ${CUBE_LIMITS.v2.maxCellFormats} Spalten mit Formatierungsregeln erlaubt.`)
      .optional(),
    compat: z.literal("v1").optional(),
  })
  .superRefine((q, ctx) => {
    const placed = new Set<string>([
      ...q.rows.map((r) => r.dim),
      ...q.columns.map((c) => c.dim),
      ...(q.pages ?? []),
    ]);
    if (placed.size > CUBE_LIMITS.v2.totalPlacedDims) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Maximal ${CUBE_LIMITS.v2.totalPlacedDims} platzierte Dimensionen gleichzeitig erlaubt.`,
        path: ["rows"],
      });
    }
    if (q.memberLabels) {
      let total = 0;
      for (const map of Object.values(q.memberLabels)) total += Object.keys(map).length;
      if (total > CUBE_LIMITS.memberLabels) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Maximal ${CUBE_LIMITS.memberLabels} eigene Mitglieder-Beschriftungen sind erlaubt.`,
          path: ["memberLabels"],
        });
      }
    }
  });

export type CubeQueryV2 = z.infer<typeof cubeQueryV2Schema>;
export const cubeQueryAnySchema = z.union([cubeQueryV1Schema, cubeQueryV2Schema]);
export type AnyCubeQuery = CubeQueryV1 | CubeQueryV2;

export const EMPTY_QUERY: CubeQuery = { measures: [], rows: [], columns: [], filters: [] };

/** Column key of a calc column: what `sort.by`, `rowFilters.measure`, `top.measure` and `columnMeta[i].measure` carry. */
export function calcKey(of: string, fn: CalcFnV2): string {
  return `${of}~${fn}`;
}

function formatDefaults(fmt: MeasureFormat | undefined): { unit?: string; decimals?: number } {
  if (!fmt) return {};
  switch (fmt.kind) {
    case "integer":
      return { decimals: fmt.decimals ?? 0, ...(fmt.unit ? { unit: fmt.unit } : {}) };
    case "decimal":
      return { decimals: fmt.decimals ?? 2, ...(fmt.unit ? { unit: fmt.unit } : {}) };
    case "intPercent":
      return { decimals: fmt.decimals ?? 0, unit: fmt.unit ?? "%" };
    case "decPercent":
      return { decimals: fmt.decimals ?? 2, unit: fmt.unit ?? "%" };
    case "durationHours":
      return { decimals: fmt.decimals ?? 1, unit: fmt.unit ?? "h" };
    case "durationDays":
      return { decimals: fmt.decimals ?? 1, unit: fmt.unit ?? "d" };
    case "durationHm":
      return { decimals: fmt.decimals ?? 4, ...(fmt.unit ? { unit: fmt.unit } : {}) };
    default:
      return {
        ...(fmt.unit ? { unit: fmt.unit } : {}),
        ...(fmt.decimals !== undefined ? { decimals: fmt.decimals } : {}),
      };
  }
}

type ExtendableCalculated = {
  key: string;
  label: string;
  expr: string;
  unit?: string;
  decimals?: number;
  format?: MeasureFormat;
};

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
export function extendCube(
  cube: CubeDef,
  q: { calculated?: readonly ExtendableCalculated[] },
): { cube: CubeDef; ast?: Map<string, ExprNode> } | { error: string } {
  const own = q.calculated ?? [];
  if (own.length === 0) return { cube };
  try {
    const taken = new Set([
      ...cube.measures.map((m) => m.key),
      ...cube.dimensions.map((d) => d.key),
      ...cubeLogicalDimensions(cube).map((d) => d.key),
    ]);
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
    const added: CubeMeasure[] = own.map((c) => {
      const defFmt = formatDefaults(c.format);
      const unit = c.unit ?? defFmt.unit;
      const decimals = c.decimals ?? defFmt.decimals;
      return {
        key: c.key,
        label: c.label,
        calculated: c.expr,
        from: c.expr,
        ...(unit ? { unit } : {}),
        ...(decimals !== undefined ? { decimals } : {}),
        ...(c.format ? { formatKind: c.format.kind } : {}),
      };
    });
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
  query: CubeQueryV2;
  calc: Map<string, ExprNode>;
  calcMembers: Map<string, CompiledCalculatedMembers>;
}

function findLevelInLogicalDim(ld: CubeLogicalDimension, levelKey: string): CubeLevel | undefined {
  for (const h of ld.hierarchies) {
    const lvl = h.levels.find((l) => l.key === levelKey);
    if (lvl) return lvl;
  }
  return undefined;
}

/**
 * Single entry point for query validation & preparation (v1 and v2).
 *
 * Calls `upgradeQuery` so v1 and v2 queries flow through ONE validation and
 * compilation pipeline, returning the extended cube, the normalized v2 query
 * and all compiled measure/member ASTs. Never throws.
 */
export function prepareCubeQuery(
  source: CubeDef,
  rawQuery: AnyCubeQuery,
): { ok: true; prepared: PreparedCubeQuery } | { ok: false; error: string } {
  try {
    const extended = extendCube(source, rawQuery);
    if ("error" in extended) return { ok: false, error: extended.error };
    const cube = extended.cube;

    // Pre-upgrade v1 checks for exact German error messages before legacy keys are collapsed into logical dims
    if (!isCubeQueryV2(rawQuery)) {
      const usedV1 = new Set<string>();
      for (const d of [...rawQuery.rows, ...rawQuery.columns]) {
        const dim = cubeDimension(cube, d);
        if (!dim) return { ok: false, error: `Unbekannte Dimension „[${d}]“ im Cube „[${cube.id}]“.` };
        if (usedV1.has(d)) return { ok: false, error: `Die Dimension „${dim.label}“ ist doppelt verwendet.` };
        usedV1.add(d);
      }
      for (const f of rawQuery.filters) {
        if (!cubeDimension(cube, f.dim)) return { ok: false, error: `Unbekannte Dimension „[${f.dim}]“ im WHERE.` };
      }
      const seenV1Pages = new Set<string>();
      for (const p of rawQuery.pages ?? []) {
        const dim = cubeDimension(cube, p);
        if (!dim) return { ok: false, error: `Unbekannte Dimension „[${p}]“ in den Seitenfiltern.` };
        if (seenV1Pages.has(p)) return { ok: false, error: `Die Dimension „${dim.label}“ ist doppelt in den Seitenfiltern.` };
        seenV1Pages.add(p);
      }
      if (rawQuery.memberLabels) {
        for (const dimKey of Object.keys(rawQuery.memberLabels)) {
          if (!cubeDimension(cube, dimKey)) {
            return { ok: false, error: `Unbekannte Dimension „[${dimKey}]“ in den Mitglieder-Beschriftungen.` };
          }
        }
      }
      for (const cm of rawQuery.calculatedMembers ?? []) {
        if (!cubeDimension(cube, cm.dim)) {
          return { ok: false, error: `Unbekannte Dimension „[${cm.dim}]“ im berechneten Mitglied „${cm.label}“.` };
        }
      }
    }

    const query = upgradeQuery(cube, rawQuery);
    const maxMeasures = query.compat === "v1" ? CUBE_LIMITS.measures : CUBE_LIMITS.v2.measures;
    if (query.measures.length === 0) return { ok: false, error: "Mindestens eine Kennzahl wählen." };
    if (query.measures.length > maxMeasures) {
      return { ok: false, error: `Maximal ${maxMeasures} Kennzahlen gleichzeitig erlaubt.` };
    }
    for (const m of query.measures) {
      if (!cubeMeasure(cube, m)) return { ok: false, error: `Unbekanntes Measure „{Measures.${m}}“ im Cube „[${cube.id}]“.` };
    }

    // Validate & compile calculated dimension members before axis/filter member checks
    const calcMembers = new Map<string, CompiledCalculatedMembers>();
    const calcMemberKeysByDim = new Map<string, Set<string>>();
    if (query.calculatedMembers?.length) {
      if (query.calculatedMembers.length > CUBE_LIMITS.v2.calculatedMembers) {
        return { ok: false, error: `Maximal ${CUBE_LIMITS.v2.calculatedMembers} berechnete Mitglieder erlaubt.` };
      }
      const byDim = new Map<string, CalculatedMemberSpec[]>();
      for (const cm of query.calculatedMembers) {
        const ld = logicalDimension(cube, cm.dim);
        if (!ld) return { ok: false, error: `Unbekannte Dimension „[${cm.dim}]“ im berechneten Mitglied „${cm.label}“.` };
        if (cm.hierarchy && !hierarchyOf(ld, cm.hierarchy)) {
          return { ok: false, error: `Unbekannte Hierarchie „${cm.hierarchy}“ der Dimension „${ld.label}“.` };
        }
        if (!CALCULATED_MEMBER_KEY.test(cm.key)) {
          return { ok: false, error: `Ungültiger Schlüssel „${cm.key}“ eines berechneten Mitglieds.` };
        }
        const list = byDim.get(cm.dim) ?? [];
        list.push(cm);
        byDim.set(cm.dim, list);
      }
      for (const [dimKey, items] of byDim) {
        const ld = logicalDimension(cube, dimKey);
        if (!ld) continue;
        // If every hierarchy level is single-level with a fixed member list, validate against it
        const defHier = hierarchyOf(ld, items[0]?.hierarchy);
        const fixedMembers = defHier && defHier.levels.length === 1 ? defHier.levels[0]?.members : undefined;
        try {
          calcMembers.set(
            dimKey,
            compileDimensionCalculatedMembers(
              { key: ld.key, label: ld.label, ...(fixedMembers ? { members: fixedMembers } : {}) },
              items,
            ),
          );
          calcMemberKeysByDim.set(dimKey, new Set(items.map((x) => x.key)));
        } catch (e) {
          return { ok: false, error: e instanceof MdxQueryError ? e.message : "Die berechneten Mitglieder sind ungültig." };
        }
      }
    }

    // Validate axes (rows & columns)
    if (query.rows.length > CUBE_LIMITS.v2.axisDims || query.columns.length > CUBE_LIMITS.v2.axisDims) {
      return { ok: false, error: `Maximal ${CUBE_LIMITS.v2.axisDims} Dimensionen pro Achse erlaubt.` };
    }
    const usedAxes = new Set<string>();
    let measuresOnAxis = false;
    for (const entry of [...query.rows, ...query.columns]) {
      if (entry.dim === MEASURES_DIM) {
        if (measuresOnAxis) return { ok: false, error: `„${MEASURES_DIM}“ darf nur einmal auf den Achsen liegen.` };
        measuresOnAxis = true;
        continue;
      }
      const ld = logicalDimension(cube, entry.dim);
      if (!ld) return { ok: false, error: `Unbekannte Dimension „[${entry.dim}]“ im Cube „[${cube.id}]“.` };
      if (entry.fixedLevel && !findLevelInLogicalDim(ld, entry.fixedLevel)) {
        return { ok: false, error: `Unbekannte Ebene „${entry.fixedLevel}“ der Dimension „${ld.label}“.` };
      }
      const uniq = query.compat === "v1" ? (entry.fixedLevel ?? entry.dim) : entry.dim;
      if (usedAxes.has(uniq)) return { ok: false, error: `Die Dimension „${ld.label}“ ist doppelt verwendet.` };
      usedAxes.add(uniq);
    }

    // Validate pages
    const seenPages = new Set<string>();
    if ((query.pages?.length ?? 0) > CUBE_LIMITS.v2.pages) {
      return { ok: false, error: `Maximal ${CUBE_LIMITS.v2.pages} Seitenfilter gleichzeitig erlaubt.` };
    }
    for (const p of query.pages ?? []) {
      if (seenPages.has(p)) return { ok: false, error: `Die Dimension „${p}“ ist doppelt in den Seitenfiltern.` };
      seenPages.add(p);
      if (p === MEASURES_DIM) {
        if (measuresOnAxis) {
          return { ok: false, error: `„${MEASURES_DIM}“ kann nicht zugleich auf einer Achse und in den Seitenfiltern liegen.` };
        }
        continue;
      }
      if (!logicalDimension(cube, p)) {
        return { ok: false, error: `Unbekannte Dimension „[${p}]“ in den Seitenfiltern.` };
      }
    }

    if (query.compat !== "v1") {
      const placed = new Set<string>([
        ...query.rows.map((r) => r.dim),
        ...query.columns.map((c) => c.dim),
        ...(query.pages ?? []),
      ]);
      if (placed.size > CUBE_LIMITS.v2.totalPlacedDims) {
        return { ok: false, error: `Maximal ${CUBE_LIMITS.v2.totalPlacedDims} platzierte Dimensionen gleichzeitig erlaubt.` };
      }
    }

    // Validate per-dimension specs (`dimensions`)
    for (const [dimKey, spec] of Object.entries(query.dimensions)) {
      if (dimKey === MEASURES_DIM) {
        if (spec.page?.members) {
          for (const ref of spec.page.members) {
            if (ref.t === "m" && !query.measures.includes(ref.k)) {
              return { ok: false, error: `Unbekanntes Measure „{Measures.${ref.k}}“ im Seitenfilter.` };
            }
          }
        }
        continue;
      }
      const ld = logicalDimension(cube, dimKey);
      if (!ld) return { ok: false, error: `Unbekannte Dimension „[${dimKey}]“ im Cube „[${cube.id}]“.` };
      const hier = hierarchyOf(ld, spec.hierarchy);
      if (!hier) {
        return { ok: false, error: `Unbekannte Hierarchie „${spec.hierarchy}“ der Dimension „${ld.label}“.` };
      }
      if (spec.level && !hier.levels.some((l) => l.key === spec.level) && !(query.compat === "v1" && findLevelInLogicalDim(ld, spec.level))) {
        return { ok: false, error: `Unbekannte Ebene „${spec.level}“ der Dimension „${ld.label}“.` };
      }
      if (spec.drilledLevel && !hier.levels.some((l) => l.key === spec.drilledLevel)) {
        return { ok: false, error: `Unbekannte Ziel-Ebene „${spec.drilledLevel}“ der Dimension „${ld.label}“.` };
      }
      if ((spec.expanded?.length ?? 0) > CUBE_LIMITS.v2.maxExpanded) {
        return { ok: false, error: `Maximal ${CUBE_LIMITS.v2.maxExpanded} aufgeklappte Elemente pro Dimension erlaubt.` };
      }
      if ((spec.bookmarks?.length ?? 0) > CUBE_LIMITS.v2.maxBookmarks) {
        return { ok: false, error: `Maximal ${CUBE_LIMITS.v2.maxBookmarks} Lesezeichen pro Dimension erlaubt.` };
      }
      if (spec.timeFilter) {
        if (ld.kind !== "time") {
          return { ok: false, error: `Ein Zeitfilter ist nur auf der Zeitdimension zulässig (nicht auf „${ld.label}“).` };
        }
        if (spec.timeFilter.from?.kind === "exact" && !parseIsoDay(spec.timeFilter.from.day)) {
          return { ok: false, error: "Ungültiges Startdatum im Zeitfilter." };
        }
        if (spec.timeFilter.to?.kind === "exact" && !parseIsoDay(spec.timeFilter.to.day)) {
          return { ok: false, error: "Ungültiges Enddatum im Zeitfilter." };
        }
      }
      const cmKeys = calcMemberKeysByDim.get(dimKey);
      const validateRefs = (refs: readonly MemberRef[] | undefined): string | null => {
        if (!refs) return null;
        for (const ref of refs) {
          if (ref.t === "rel" && ld.kind !== "time") {
            return `Relative Zeiträume sind nur auf der Zeitdimension zulässig (nicht auf „${ld.label}“).`;
          }
          if (ref.t === "cm" && !cmKeys?.has(ref.k)) {
            return `Unbekanntes berechnetes Mitglied „[${ld.key}].[${ref.k}]“.`;
          }
          if (ref.t === "m") {
            const targetLevel = ref.l
              ? findLevelInLogicalDim(ld, ref.l)
              : spec.level
                ? findLevelInLogicalDim(ld, spec.level)
                : hier.levels.length === 1
                  ? hier.levels[0]
                  : undefined;
            if (ref.l && !targetLevel) {
              return `Unbekannte Ebene „${ref.l}“ der Dimension „${ld.label}“.`;
            }
            if (targetLevel?.members) {
              const allowNone = query.compat !== "v1" && ref.k === NONE_MEMBER_KEY;
              if (!allowNone && !targetLevel.members.includes(ref.k) && !cmKeys?.has(ref.k)) {
                return `Unbekanntes Mitglied „[${targetLevel.key}].[${ref.k}]“.`;
              }
            }
          }
        }
        return null;
      };
      const refErr = validateRefs(spec.members) ?? validateRefs(spec.page?.members) ?? validateRefs(spec.bookmarks);
      if (refErr) return { ok: false, error: refErr };
    }

    if (query.memberLabels) {
      let count = 0;
      for (const [dimKey, map] of Object.entries(query.memberLabels)) {
        if (!logicalDimension(cube, dimKey) && !cubeDimension(cube, dimKey)) {
          return { ok: false, error: `Unbekannte Dimension „[${dimKey}]“ in den Mitglieder-Beschriftungen.` };
        }
        count += Object.keys(map).length;
      }
      if (count > CUBE_LIMITS.memberLabels) {
        return { ok: false, error: `Maximal ${CUBE_LIMITS.memberLabels} eigene Mitglieder-Beschriftungen sind erlaubt.` };
      }
    }

    const hasColDim = query.columns.some((c) => c.dim !== MEASURES_DIM);
    const calcKeys = new Set<string>();
    const maxCalcs = query.compat === "v1" ? CUBE_LIMITS.calcs : CUBE_LIMITS.v2.calcs;
    if ((query.calcs?.length ?? 0) > maxCalcs) {
      return { ok: false, error: `Maximal ${maxCalcs} berechnete Spalten erlaubt.` };
    }
    for (const c of query.calcs ?? []) {
      if (!query.measures.includes(c.of)) {
        return { ok: false, error: `Eine berechnete Spalte bezieht sich auf die nicht gewählte Kennzahl „${c.of}“.` };
      }
      const k = calcKey(c.of, c.fn);
      if (calcKeys.has(k)) return { ok: false, error: `Die berechnete Spalte „${k}“ ist doppelt.` };
      calcKeys.add(k);
    }

    if (query.sort) {
      if (query.sort.by !== "label" && !query.measures.includes(query.sort.by) && !calcKeys.has(query.sort.by)) {
        return { ok: false, error: "Sortiert werden kann nur nach einer gewählten Kennzahl." };
      }
      if (query.sort.colCoord !== undefined && !hasColDim) {
        return { ok: false, error: "Die Sortierung nach einer Spalte braucht eine Spalten-Dimension." };
      }
      if (query.sort.total) {
        if (!hasColDim) return { ok: false, error: "Die Sortierung nach der Summenspalte braucht eine Spalten-Dimension." };
        if (query.sort.colCoord !== undefined) return { ok: false, error: "Sortierung nach Spalte und Summenspalte schließen sich aus." };
        if (!query.measures.includes(query.sort.by)) {
          return { ok: false, error: "Die Summenspalte kann nur nach einer gewählten Kennzahl sortiert werden." };
        }
      }
    }

    for (const f of query.rowFilters ?? []) {
      const isText = f.op === "matches" || f.op === "notMatches";
      if (isText) {
        if (!f.pattern || !isSafeRegexPattern(f.pattern)) {
          return { ok: false, error: "Suchmuster zu lang oder unzulässig komplex." };
        }
        continue;
      }
      if (!f.measure || (!query.measures.includes(f.measure) && !calcKeys.has(f.measure))) {
        return { ok: false, error: `Ein Zeilenfilter bezieht sich auf die nicht gewählte Kennzahl „${f.measure ?? ""}“.` };
      }
      if (f.value === undefined) return { ok: false, error: "Der Zeilenfilter braucht einen Vergleichswert." };
      if (f.op === "between" && f.value2 === undefined) return { ok: false, error: "Der Zeilenfilter „zwischen“ braucht zwei Werte." };
      if (f.colCoord !== undefined && !hasColDim) return { ok: false, error: "Ein Zeilenfilter auf eine Spalte braucht eine Spalten-Dimension." };
    }

    if (query.top) {
      if (!query.measures.includes(query.top.measure) && !calcKeys.has(query.top.measure)) {
        return { ok: false, error: `Die Auswahl der obersten/untersten Zeilen bezieht sich auf die nicht gewählte Kennzahl „${query.top.measure}“.` };
      }
      if (query.top.colCoord !== undefined && !hasColDim) {
        return { ok: false, error: "Die Auswahl der obersten/untersten Zeilen nach einer Spalte braucht eine Spalten-Dimension." };
      }
    }

    for (const cf of query.cellFormats ?? []) {
      if (!query.measures.includes(cf.measure) && !calcKeys.has(cf.measure)) {
        return { ok: false, error: `Eine Zellformatierung bezieht sich auf die nicht gewählte Kennzahl „${cf.measure}“.` };
      }
    }

    const calc = extended.ast ?? parseCalculatedMeasures(cube);
    return { ok: true, prepared: { cube, query, calc, calcMembers } };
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
export function cubeQueryError(cube: CubeDef, q: AnyCubeQuery): string | null {
  const res = prepareCubeQuery(cube, q);
  return res.ok ? null : res.error;
}

/** More selected members than this are counted instead of listed in `pageFilterLine`. */
const PAGE_LINE_MEMBERS = 4;

function formatPageSelection(labels: string[]): string {
  if (labels.length === 0) return "alle";
  if (labels.length <= PAGE_LINE_MEMBERS) return labels.join(", ");
  return `${labels.slice(0, PAGE_LINE_MEMBERS - 1).join(", ")} und ${labels.length - (PAGE_LINE_MEMBERS - 1)} weitere`;
}

const REL_LABELS = new Map<RelativeTimeId, string>(RELATIVE_TIME_PRESETS.map((p) => [p.id, p.label]));

/**
 * The page-filter selection of a query as one line of text for a finished report,
 * e.g. "Team: Team Basic · Queue: alle" – there the dropdowns of the editor are
 * not interactive, so the reader must be told what the numbers are limited to.
 *
 * Supports both v1 (byte-for-byte unchanged wording) and v2 queries. Never throws.
 */
export function pageFilterLine(cube: CubeDef, q: AnyCubeQuery): string | undefined {
  if (isCubeQueryV2(q)) {
    const parts: string[] = [];
    for (const dimKey of new Set(q.pages ?? [])) {
      const spec = q.dimensions[dimKey];
      if (dimKey === MEASURES_DIM) {
        const refs = spec?.page?.members ?? [];
        const labels = refs
          .filter((r): r is Extract<MemberRef, { t: "m" }> => r.t === "m")
          .map((r) => cubeMeasure(cube, r.k)?.label ?? r.k);
        parts.push(`${MEASURES_DIM}: ${formatPageSelection(labels)}`);
        continue;
      }
      const ld = logicalDimension(cube, dimKey);
      if (!ld) continue;
      const refs = spec?.page?.members ?? [];
      if (refs.length === 0 || refs.some((r) => r.t === "all")) {
        parts.push(`${ld.label}: alle`);
        continue;
      }
      const hier = hierarchyOf(ld, spec?.hierarchy);
      const labels = refs.map((r) => {
        if (r.t === "all") return hier?.allMemberLabel ?? "alle";
        if (r.t === "rel") return REL_LABELS.get(r.id) ?? r.id;
        if (r.t === "cm") {
          return (
            q.memberLabels?.[dimKey]?.[r.k] ??
            q.calculatedMembers?.find((cm) => cm.dim === dimKey && cm.key === r.k)?.label ??
            r.k
          );
        }
        if (r.k === NONE_MEMBER_KEY) return NONE_MEMBER_LABEL;
        const lvl = r.l ? findLevelInLogicalDim(ld, r.l) : hier?.levels[0];
        return q.memberLabels?.[dimKey]?.[r.k] ?? lvl?.memberLabels?.[r.k] ?? r.k;
      });
      parts.push(`${ld.label}: ${formatPageSelection(labels)}`);
    }
    return parts.length ? parts.join(" · ") : undefined;
  }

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
    // by its own label, like the header of the same field in the table (see `cubeField`)
    parts.push(`${dim.label}: ${formatPageSelection(labels)}`);
  }
  return parts.length ? parts.join(" · ") : undefined;
}

/** Parses untrusted input (API body, stored report) into a v1 query, or a German error. */
export function parseCubeQuery(input: unknown): { ok: true; query: CubeQuery } | { ok: false; error: string } {
  const parsed = cubeQuerySchema.safeParse(input);
  if (parsed.success) return { ok: true, query: parsed.data };
  return { ok: false, error: parsed.error.issues[0]?.message ?? "Ungültige Abfrage." };
}

/** Parses untrusted input into a v2 query (`v: 2`), or a German error. */
export function parseCubeQueryV2(input: unknown): { ok: true; query: CubeQueryV2 } | { ok: false; error: string } {
  const parsed = cubeQueryV2Schema.safeParse(input);
  if (parsed.success) return { ok: true, query: parsed.data };
  return { ok: false, error: parsed.error.issues[0]?.message ?? "Ungültige Abfrage." };
}

function hasV2Marker(input: unknown): boolean {
  return typeof input === "object" && input !== null && "v" in input && input.v === 2;
}

/** Parses untrusted input into either a v1 or v2 query, dispatching on `v === 2`. */
export function parseAnyCubeQuery(input: unknown): { ok: true; query: AnyCubeQuery } | { ok: false; error: string } {
  if (hasV2Marker(input)) {
    return parseCubeQueryV2(input);
  }
  return parseCubeQuery(input);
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

function escapeSpecJson(value: unknown): string {
  return JSON.stringify(value).replace(/[<>'&`]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}

function querySpecV2(q: CubeQueryV2): string {
  const lean: Record<string, unknown> = { v: 2, measures: q.measures };
  if (q.rows.length) lean.rows = q.rows;
  const isDefaultCols = q.columns.length === 1 && q.columns[0]?.dim === MEASURES_DIM && q.columns[0]?.fixedLevel === undefined;
  if (!isDefaultCols) lean.columns = q.columns;
  if (q.pages?.length) lean.pages = q.pages;
  if (Object.keys(q.dimensions).length) lean.dimensions = q.dimensions;
  if (q.nonEmpty && (q.nonEmpty.rows !== undefined || q.nonEmpty.pages !== undefined)) lean.nonEmpty = q.nonEmpty;
  if (q.hideEmpty && (q.hideEmpty.rows !== undefined || q.hideEmpty.columns !== undefined)) lean.hideEmpty = q.hideEmpty;
  if (q.totals && (q.totals.rows !== undefined || q.totals.columns !== undefined)) lean.totals = q.totals;
  if (q.rowFilters?.length) lean.rowFilters = q.rowFilters;
  if (q.top) lean.top = q.top;
  if (q.sort) lean.sort = q.sort;
  if (q.limit !== undefined) lean.limit = q.limit;
  if (q.calcs?.length) lean.calcs = q.calcs;
  if (q.calculated?.length) lean.calculated = q.calculated;
  if (q.calculatedMembers?.length) lean.calculatedMembers = q.calculatedMembers;
  if (q.memberLabels) {
    const clean: Record<string, Record<string, string>> = {};
    for (const [dimKey, map] of Object.entries(q.memberLabels)) {
      const entries = Object.entries(map).filter(([, label]) => label.trim() !== "");
      if (entries.length) clean[dimKey] = Object.fromEntries(entries);
    }
    if (Object.keys(clean).length) lean.memberLabels = clean;
  }
  if (q.cellFormats?.length) lean.cellFormats = q.cellFormats;
  if (q.compat) lean.compat = q.compat;
  return escapeSpecJson(lean);
}

/**
 * The query as the value of the `spec` attribute of `<QueryCube … />`. Characters
 * that could end the attribute or the tag are written as JSON escapes, so the text
 * stays valid JSON and a single well-formed attribute.
 *
 * Supports both v1 (byte-for-byte stable for stored reports) and v2 (`v: 2`).
 */
export function querySpec(q: AnyCubeQuery): string {
  if (isCubeQueryV2(q)) return querySpecV2(q);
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
  return escapeSpecJson(lean);
}

export function parseQuerySpec(spec: string): { ok: true; query: CubeQuery } | { ok: false; error: string };
export function parseQuerySpec(spec: string, opts: { allowV2: true }): { ok: true; query: AnyCubeQuery } | { ok: false; error: string };
export function parseQuerySpec(
  spec: string,
  opts?: { allowV2?: boolean },
): { ok: true; query: AnyCubeQuery } | { ok: false; error: string } {
  const maxLen = opts?.allowV2 ? CUBE_LIMITS.v2.maxSpecLen : CUBE_LIMITS.maxSpecLen;
  if (spec.length > maxLen) return { ok: false, error: "Die Abfrage ist zu lang." };
  let raw: unknown;
  try {
    raw = JSON.parse(spec);
  } catch {
    return { ok: false, error: "Die Abfrage (spec) ist kein gültiges JSON." };
  }
  if (opts?.allowV2) {
    if (!hasV2Marker(raw) && spec.length > CUBE_LIMITS.maxSpecLen) {
      return { ok: false, error: "Die Abfrage ist zu lang." };
    }
    return parseAnyCubeQuery(raw);
  }
  return parseCubeQuery(raw);
}

/** Key of one `<QueryCube … />` in the result map a report page hands to its widgets. */
export function resultKey(cube: string, spec: string | undefined, query: string | undefined): string {
  return `${cube}${spec ? "s:" + spec : "q:" + (query ?? "")}`;
}
