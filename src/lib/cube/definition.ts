/**
 * Cube definitions: a cube described as a mapping of source columns.
 *
 * A source is a flat table (rows with named columns): the sample ticket table or
 * an uploaded CSV file. A definition says what every column is – a dimension, a
 * measure, a date, the team – and from that the cube schema (`cubeFromDefinition`)
 * and the facts (`factsFromRows`) are derived. There is no per-cube code.
 *
 * How rows become facts:
 * - Without a date column every row is one fact group: its dimension values, the
 *   row count (if the definition has one) and its measure values.
 * - A date column turns the cube into a time series. Every date in a row is an
 *   event on that day: the date's own count measure ("Eingang" for the date of
 *   arrival) and all measures booked by that date. The time levels (year, month,
 *   calendar week, day, weekday) come from the date of the event: they are one
 *   dimension ("Zeit") in the report builder, but each level is its own queryable
 *   dimension key (Jahr, Monat, Zeit, Tag, Wochentag).
 *
 * PURE module: importable from client components, server code and scripts.
 */

import { z } from "zod";
import { dayLabel, monthOf, weekdayOf, weekOf } from "./dataset";
import type { CubeDef, CubeDimension, CubeFact, CubeMeasure } from "./schema";
import { buildLogicalDimensions } from "./schema";

export type SourceRow = Record<string, unknown>;

export const COLUMN_ROLES = ["dimension", "measure", "date", "team", "ignore"] as const;
export type ColumnRole = (typeof COLUMN_ROLES)[number];

export const ROLE_LABEL: Record<ColumnRole, string> = {
  dimension: "Dimension",
  measure: "Kennzahl",
  date: "Datum",
  team: "Team",
  ignore: "Ignorieren",
};

export const ROLE_HELP: Record<ColumnRole, string> = {
  dimension: "Merkmal, nach dem aufgeteilt und gefiltert wird (z. B. Queue).",
  measure: "Zahl, die zusammengefasst wird (Summe, Durchschnitt, Minimum, Maximum).",
  date: "Datum eines Ereignisses. Erzeugt die Zeit-Dimensionen und zählt die Ereignisse.",
  team: "Team, zu dem die Zeile gehört. Wird zur Dimension „Team“; personenbezogene Cubes zeigen Leads nur ihr eigenes Team.",
  ignore: "Die Spalte wird nicht verwendet.",
};

/**
 * The levels of the time dimension, in hierarchy order from coarsest to
 * finest. They are ONE dimension in the builder ("Zeit", see `CubeDimension.levels`)
 * but each level is its own queryable dimension key – old reports that query
 * [Zeit], [Monat] or [Wochentag] keep working unchanged.
 */
export const TIME_PARTS = ["Jahr", "Monat", "Zeit", "Tag", "Wochentag"] as const;
export type TimePart = (typeof TIME_PARTS)[number];

const key = z.string().trim().regex(/^[A-Za-z0-9_-]{1,40}$/, "Schlüssel: nur Buchstaben, Ziffern, _ und -.");
const label = z.string().trim().min(1, "Name fehlt.").max(80);

/** Date formats a date column can be read in; without one ISO and "TT.MM.JJJJ" are recognised. */
export const DATE_FORMATS = ["dmy", "mdy", "ymd", "unix", "unixms"] as const;
export type DateFormat = (typeof DATE_FORMATS)[number];

/**
 * Part of a text value (declarative, no code): the first / last n characters, or
 * the text before / after the first occurrence of a separator.
 */
const textPartSchema = z
  .object({ mode: z.enum(["first", "last", "before", "after"]), arg: z.string().min(1).max(20) })
  .refine((p) => (p.mode === "first" || p.mode === "last" ? /^[1-9]\d{0,2}$/.test(p.arg) : true), {
    message: "Anzahl Zeichen: 1 bis 999.",
  });
export type TextPart = z.infer<typeof textPartSchema>;

const scaleSchema = z.object({
  op: z.enum(["mul", "div"]),
  by: z.number().finite().refine((n) => n !== 0, "Der Faktor darf nicht 0 sein."),
});
export type Scale = z.infer<typeof scaleSchema>;

export const columnMappingSchema = z.object({
  /** Column of the source table. One column may be mapped more than once (e.g. Ø and maximum). */
  column: z.string().min(1).max(120),
  role: z.enum(COLUMN_ROLES),
  /** Stable key of the dimension / measure; for a date: key of its count measure (optional). */
  key: key.optional(),
  label: label.optional(),
  description: z.string().max(300).optional(),
  // dimension
  group: z.string().max(40).optional(),
  /** Fixed order of the members; other values follow in the order of the data. */
  members: z.array(z.string().max(120)).max(100).optional(),
  memberLabels: z.record(z.string().max(120)).optional(),
  /** The values identify a person: the cube is then only for team leads and management. */
  personal: z.boolean().optional(),
  /** Optional dimension key this column is a descriptive property of (member property). */
  propertyOf: key.optional(),
  // measure
  aggregate: z.enum(["sum", "avg", "min", "max", "distinctCount"]).optional(),
  unit: z.string().max(12).optional(),
  decimals: z.number().int().min(0).max(4).optional(),
  /** Date column whose day the value is booked on (time series only). */
  bookedBy: z.string().max(120).optional(),
  hidden: z.boolean().optional(),
  // value transforms, applied while reading the rows (declarative only: never code)
  /** dimension: use only a part of the text. */
  textPart: textPartSchema.optional(),
  /** measure: multiply or divide every value (e.g. seconds → minutes). */
  scale: scaleSchema.optional(),
  /** date: the format of the source values. */
  dateFormat: z.enum(DATE_FORMATS).optional(),
});
export type ColumnMapping = z.infer<typeof columnMappingSchema>;

export const cubeDefinitionSchema = z.object({
  id: key,
  label,
  description: z.string().max(300).default(""),
  /** Id of the source table (`sources.ts`). */
  source: z.string().min(1).max(80),
  /** Only rows that pass this test belong to the cube. */
  rowFilter: z
    .object({ column: z.string().min(1).max(120), op: z.enum(["empty", "notEmpty", "equals"]), value: z.string().max(120).optional() })
    .optional(),
  /** Counts the rows (cubes without a date column), e.g. "Aktive Tickets". */
  rowCount: z.object({ key, label, description: z.string().max(300).optional() }).optional(),
  columns: z.array(columnMappingSchema).max(80),
  /** Measures calculated from other measures after aggregation: `+ - * /` and parentheses. */
  calculated: z
    .array(
      z.object({
        key,
        label,
        formula: z.string().min(1).max(200),
        unit: z.string().max(12).optional(),
        decimals: z.number().int().min(0).max(4).optional(),
        description: z.string().max(300).optional(),
        hidden: z.boolean().optional(),
      }),
    )
    .max(30)
    .default([]),
  /** Time levels derived from the date columns; default: all five. */
  timeParts: z.array(z.enum(TIME_PARTS)).optional(),
});
export type CubeDefinition = z.infer<typeof cubeDefinitionSchema>;

/**
 * Tidies a definition as the mapping editor sends it, BEFORE it is validated:
 * a column that is not mapped (role "ignore") may still carry the name or key it
 * had while it was mapped. An empty one is invisible in the editor – it must not
 * fail the check with "Name fehlt." – so it is dropped. Mapped columns are left
 * alone: there an empty name is a real mistake.
 */
export function cleanDefinitionInput(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || !Array.isArray((raw as { columns?: unknown }).columns)) return raw;
  const blank = (v: unknown) => typeof v === "string" && v.trim() === "";
  const columns = (raw as { columns: unknown[] }).columns.map((c) => {
    if (!c || typeof c !== "object" || (c as { role?: unknown }).role !== "ignore") return c;
    const next: Record<string, unknown> = { ...(c as Record<string, unknown>) };
    if (blank(next.label)) delete next.label;
    if (blank(next.key)) delete next.key;
    return next;
  });
  return { ...(raw as Record<string, unknown>), columns };
}

/**
 * German message for a failed schema check that says WHERE the problem is: the
 * bare schema message ("Name fehlt.") does not tell which of the many name
 * fields of a cube is meant. `raw` is the checked input (for the column names).
 */
export function definitionIssueText(issue: { path: (string | number)[]; message: string }, raw: unknown): string {
  const [area, index, field] = issue.path;
  const list = (name: string): Record<string, unknown> | undefined => {
    const items = raw && typeof raw === "object" ? (raw as Record<string, unknown>)[name] : undefined;
    const item = Array.isArray(items) && typeof index === "number" ? items[index] : undefined;
    return item && typeof item === "object" ? (item as Record<string, unknown>) : undefined;
  };
  const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  if (area === "label") return "Der Name des Cubes fehlt.";
  if (area === "rowCount") return field === undefined && index === "label" ? "Der Name des Zeilenzählers fehlt." : `Zeilenzähler: ${issue.message}`;
  if (area === "columns" && typeof index === "number") {
    const column = text(list("columns")?.column) ?? `Nr. ${index + 1}`;
    return field === "label" ? `Der Name für die Spalte „${column}“ fehlt.` : `Spalte „${column}“: ${issue.message}`;
  }
  if (area === "calculated" && typeof index === "number") {
    const name = text(list("calculated")?.label);
    if (field === "label") return `Der Name der berechneten Kennzahl Nr. ${index + 1} fehlt.`;
    return `Berechnete Kennzahl ${name ? `„${name}“` : `Nr. ${index + 1}`}: ${issue.message}`;
  }
  return issue.message;
}

const TIME_DIMS: Record<TimePart, CubeDimension> = {
  Jahr: { key: "Jahr", label: "Jahr", group: "Zeit", kind: "time", description: "Kalenderjahr." },
  Monat: { key: "Monat", label: "Monat", group: "Zeit", kind: "time", description: "Kalendermonat." },
  Zeit: { key: "Zeit", label: "Kalenderwoche", group: "Zeit", kind: "time", description: "Kalenderwoche (Montag bis Sonntag)." },
  Tag: { key: "Tag", label: "Tag", group: "Zeit", kind: "time", description: "Kalendertag." },
  Wochentag: { key: "Wochentag", label: "Wochentag", group: "Zeit", description: "Wochentag des Ereignisses.", members: ["Mo", "Di", "Mi", "Do", "Fr", "Sa", "So"] },
};

/** UI label of a time level (e.g. for "erzeugt …" in the data model). */
export function timePartLabel(part: TimePart): string {
  return TIME_DIMS[part].label;
}

/** The selected time levels in hierarchy order (coarsest first). */
function canonicalParts(def: CubeDefinition): TimePart[] {
  const parts = def.timeParts ?? TIME_PARTS;
  return [...parts].sort((a, b) => TIME_PARTS.indexOf(a) - TIME_PARTS.indexOf(b));
}

/** Key of the dimension a team column becomes. */
export const TEAM_KEY = "Team";

function dateColumns(def: CubeDefinition): ColumnMapping[] {
  return def.columns.filter((c) => c.role === "date");
}

/** German message when the definition is inconsistent, or null. */
export function definitionError(def: CubeDefinition, sourceColumns?: string[]): string | null {
  const keys = new Set<string>();
  const claim = (k: string, what: string): string | null => {
    if (keys.has(k)) return `Der Schlüssel „${k}“ ist doppelt vergeben (${what}).`;
    keys.add(k);
    return null;
  };
  const dates = dateColumns(def);
  if (dates.length) for (const part of def.timeParts ?? TIME_PARTS) keys.add(part);
  if (def.rowCount) {
    const e = claim(def.rowCount.key, "Zeilenzähler");
    if (e) return e;
  }
  let measures = def.rowCount ? 1 : 0;
  for (const c of def.columns) {
    if (sourceColumns && !sourceColumns.includes(c.column)) return `Die Spalte „${c.column}“ gibt es in der Quelle nicht.`;
    if (c.role === "ignore") continue;
    if (c.role === "team") {
      const e = claim(TEAM_KEY, "Team-Spalte");
      if (e) return e;
      continue;
    }
    if (c.role === "date" && !c.key) continue;
    if (!c.key || !c.label) return `Die Spalte „${c.column}“ braucht einen Namen und einen Schlüssel.`;
    const e = claim(c.key, `Spalte „${c.column}“`);
    if (e) return e;
    if (c.role !== "dimension") measures++;
    if (c.role === "measure" && c.bookedBy && !dates.some((d) => d.column === c.bookedBy)) {
      return `Die Kennzahl „${c.label}“ wird nach „${c.bookedBy}“ gebucht, das ist aber keine Datumsspalte.`;
    }
    if (c.role === "measure" && dates.length && !c.bookedBy) {
      return `Die Kennzahl „${c.label}“ braucht ein Datum, nach dem sie gebucht wird.`;
    }
  }
  for (const c of def.calculated) {
    const e = claim(c.key, `berechnete Kennzahl „${c.label}“`);
    if (e) return e;
  }
  const dimKeys = new Set<string>();
  if (dates.length) for (const part of def.timeParts ?? TIME_PARTS) dimKeys.add(part);
  for (const c of def.columns) {
    if (c.role === "team") dimKeys.add(TEAM_KEY);
    else if (c.role === "dimension" && c.key) dimKeys.add(c.key);
  }
  for (const c of def.columns) {
    if (c.role === "ignore" || !c.propertyOf) continue;
    if (!dimKeys.has(c.propertyOf)) {
      return `Die Spalte „${c.column}“ ist eine Eigenschaft der unbekannten Dimension „${c.propertyOf}“.`;
    }
    if (c.key && c.propertyOf === c.key) {
      return `Die Spalte „${c.column}“ kann keine Eigenschaft von sich selbst sein.`;
    }
  }
  if (def.columns.filter((c) => c.role === "team").length > 1) return "Es kann nur eine Team-Spalte geben.";
  if (measures === 0) return "Der Cube braucht mindestens eine Kennzahl (Kennzahl-Spalte, gezähltes Datum oder Zeilenzähler).";
  return null;
}

/** The cube schema the engine and the report builder work with. */
export function cubeFromDefinition(def: CubeDefinition, source?: { id: string; label: string }, opts: { groupsAreHeadings?: boolean } = {}): CubeDef {
  const dimensions: CubeDimension[] = [];
  const measures: CubeMeasure[] = [];
  const dates = dateColumns(def);
  let timeAdded = false;
  const addTime = () => {
    if (timeAdded || !dates.length) return;
    timeAdded = true;
    const parts = canonicalParts(def);
    const from = dates.map((d) => d.column).join(", ");
    // the time levels are one dimension in the builder: the coarsest level
    // (the hierarchy head) carries the levels, the rest only their own key
    const levels = parts.map((p) => ({ key: p, label: TIME_DIMS[p].label }));
    for (const [i, part] of parts.entries()) dimensions.push({ ...TIME_DIMS[part], from, ...(i === 0 ? { levels } : {}) });
  };
  if (def.rowCount) measures.push({ ...def.rowCount, aggregate: "sum", from: "Anzahl der Zeilen" });
  for (const c of def.columns) {
    if (c.role === "team") {
      dimensions.push({ key: TEAM_KEY, label: "Team", from: c.column, group: "Organisation", description: "Team, zu dem der Vorgang gehört.", ...(c.memberLabels ? { memberLabels: c.memberLabels } : {}) });
    } else if (c.role === "dimension" && c.key) {
      dimensions.push({
        key: c.key,
        label: c.label ?? c.key,
        from: c.column,
        ...(c.group ? { group: c.group } : {}),
        ...(c.description ? { description: c.description } : {}),
        ...(c.members?.length ? { members: c.members } : {}),
        ...(c.memberLabels ? { memberLabels: c.memberLabels } : {}),
      });
    } else if (c.role === "date") {
      addTime();
      if (c.key) {
        measures.push({ key: c.key, label: c.label ?? c.key, aggregate: "sum", from: `Anzahl nach ${c.column}`, ...(c.description ? { description: c.description } : {}), ...(c.hidden ? { hidden: true } : {}) });
      }
    } else if (c.role === "measure" && c.key) {
      measures.push({
        key: c.key,
        label: c.label ?? c.key,
        aggregate: c.aggregate ?? "sum",
        from: c.column,
        ...(c.unit ? { unit: c.unit } : {}),
        ...(c.decimals !== undefined ? { decimals: c.decimals } : {}),
        ...(c.description ? { description: c.description } : {}),
        ...(c.hidden ? { hidden: true } : {}),
      });
    }
  }
  // Fields with the same dimension name are the levels of ONE dimension in the
  // report builder ("Person" → First name, Last name), like the time levels:
  // the first field carries the levels, each level stays its own queryable key.
  // A single field whose dimension name is just its own name is a plain dimension.
  // The built-in cubes use `group` as a loose heading ("Ticket": Queue, Alter, …),
  // not as a dimension name: they pass `groupsAreHeadings` and keep flat dimensions.
  const byName = new Map<string, ColumnMapping[]>();
  for (const c of def.columns) {
    const name = c.group?.trim();
    if (!opts.groupsAreHeadings && c.role === "dimension" && c.key && name) byName.set(name, [...(byName.get(name) ?? []), c]);
  }
  for (const [name, cols] of byName) {
    if (cols.length === 1 && (cols[0].label ?? cols[0].key) === name) continue;
    const head = dimensions.find((d) => d.key === cols[0].key);
    if (head) head.levels = cols.map((c) => ({ key: c.key!, label: c.label ?? c.key! }));
  }
  // Attach declarative member properties (columns with `propertyOf`) to their target dimension
  const propsByDim = new Map<string, { key: string; label: string; from?: string }[]>();
  for (const c of def.columns) {
    if (c.role === "ignore" || !c.propertyOf || !c.key) continue;
    const list = propsByDim.get(c.propertyOf) ?? [];
    list.push({ key: c.key, label: c.label ?? c.key, from: c.column });
    propsByDim.set(c.propertyOf, list);
  }
  for (const [dimKey, props] of propsByDim) {
    const target = dimensions.find((d) => d.key === dimKey);
    if (target && props.length) target.properties = props;
  }
  for (const c of def.calculated) {
    measures.push({
      key: c.key,
      label: c.label,
      calculated: c.formula,
      from: c.formula,
      ...(c.unit ? { unit: c.unit } : {}),
      ...(c.decimals !== undefined ? { decimals: c.decimals } : {}),
      ...(c.description ? { description: c.description } : {}),
      ...(c.hidden ? { hidden: true } : {}),
    });
  }
  return {
    id: def.id,
    label: def.label,
    description: def.description,
    dimensions,
    logicalDimensions: buildLogicalDimensions(dimensions),
    measures,
    ...(def.columns.some((c) => c.role === "dimension" && c.personal) ? { perPerson: true } : {}),
    ...(source ? { source } : {}),
  };
}

// ── Reading values ───────────────────────────────────────────────────────────

export function isEmpty(v: unknown): boolean {
  return v === null || v === undefined || (typeof v === "string" && v.trim() === "");
}

/** True when parts look like valid thousands grouping: 1–3 leading digits followed by 3-digit groups. */
function isThousandsGrouped(parts: string[]): boolean {
  return parts.length >= 2 && /^\d{1,3}$/.test(parts[0]) && parts.slice(1).every((p) => /^\d{3}$/.test(p));
}

/**
 * A number from a cell: 12, "12", "1.234,5", "1,234.56", "1.234.567", "1,234,567", "12,5", "12.5".
 * Handles both German and English thousands/decimal formats without silent mis-scaling.
 */
export function toNumber(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? (v === 0 ? 0 : v) : null;
  if (typeof v !== "string") return null;
  const s = v.trim().replace(/[\s\u00A0]/g, "");
  if (!s || !/^[-+]?[\d.,]+$/.test(s)) return null;
  const sign = s[0] === "-" ? -1 : 1;
  const body = s[0] === "-" || s[0] === "+" ? s.slice(1) : s;
  if (!body || !/\d/.test(body)) return null;

  const dots = (body.match(/\./g) ?? []).length;
  const commas = (body.match(/,/g) ?? []).length;
  let normalized: string;

  if (dots > 0 && commas > 0) {
    const lastDot = body.lastIndexOf(".");
    const lastComma = body.lastIndexOf(",");
    if (lastComma > lastDot) {
      // German: 1.234,56
      if (commas > 1 || !isThousandsGrouped(body.slice(0, lastComma).split("."))) return null;
      normalized = `${body.slice(0, lastComma).replace(/\./g, "")}.${body.slice(lastComma + 1)}`;
    } else {
      // English: 1,234.56
      if (dots > 1 || !isThousandsGrouped(body.slice(0, lastDot).split(","))) return null;
      normalized = `${body.slice(0, lastDot).replace(/,/g, "")}.${body.slice(lastDot + 1)}`;
    }
  } else if (dots > 1) {
    if (!isThousandsGrouped(body.split("."))) return null;
    normalized = body.replace(/\./g, "");
  } else if (commas > 1) {
    if (!isThousandsGrouped(body.split(","))) return null;
    normalized = body.replace(/,/g, "");
  } else if (commas === 1) {
    normalized = body.replace(",", ".");
  } else {
    normalized = body;
  }

  const n = sign * Number(normalized);
  return Number.isFinite(n) ? (n === 0 ? 0 : n) : null;
}

const berlinDay = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit" });

function validDay(y: string, m: string, d: string): string | null {
  const day = `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
  const t = Date.parse(`${day}T00:00:00Z`);
  return Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== day ? null : day;
}

/**
 * The day "YYYY-MM-DD" of a cell: ISO dates, ISO timestamps (converted to
 * Europe/Berlin when an explicit timezone offset is present) and "TT.MM.JJJJ".
 * Rejects impossible calendar dates such as "2026-02-31".
 */
export function toDay(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s)!;
    if (!validDay(m[1], m[2], m[3])) return null;
    const t = Date.parse(s.replace(" ", "T"));
    return Number.isNaN(t) ? null : berlinDay.format(new Date(t));
  }
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T ]\d{2}:\d{2})/.exec(s);
  if (iso) return validDay(iso[1], iso[2], iso[3]);
  const de = /^(\d{1,2})\.(\d{1,2})\.(\d{4})(?:$|\s)/.exec(s);
  if (de) return validDay(de[3], de[2], de[1]);
  return null;
}

/** The day of a cell in a given format (Unix timestamps as Berlin days); without a format `toDay`. */
export function readDay(v: unknown, format?: DateFormat): string | null {
  if (!format) return toDay(v);
  if (format === "unix" || format === "unixms") {
    const n = toNumber(v);
    if (n === null) return null;
    const date = new Date(format === "unix" ? n * 1000 : n);
    return Number.isNaN(date.getTime()) ? null : berlinDay.format(date);
  }
  const s = typeof v === "number" ? String(v) : typeof v === "string" ? v.trim() : "";
  if (format === "ymd") {
    const m = /^(\d{4})(\d{2})(\d{2})/.exec(s);
    return m ? validDay(m[1], m[2], m[3]) : null;
  }
  const m = /^(\d{1,2})[./-](\d{1,2})[./-](\d{4})/.exec(s);
  if (!m) return null;
  return format === "dmy" ? validDay(m[3], m[2], m[1]) : validDay(m[3], m[1], m[2]);
}

/** The text of a cell, cut to `part`; null when empty. A missing separator keeps the whole text. */
export function readText(v: unknown, part?: TextPart): string | null {
  if (isEmpty(v)) return null;
  const s = String(v).trim();
  if (!part) return s;
  let out = s;
  if (part.mode === "first") out = s.slice(0, Number(part.arg));
  else if (part.mode === "last") out = s.slice(-Number(part.arg));
  else {
    const at = s.indexOf(part.arg);
    if (at >= 0) out = part.mode === "before" ? s.slice(0, at) : s.slice(at + part.arg.length);
  }
  out = out.trim();
  return out === "" ? null : out;
}

/** The number of a cell, multiplied or divided by its factor. */
export function readNumber(v: unknown, scale?: Scale): number | null {
  const n = toNumber(v);
  if (n === null || !scale) return n;
  const out = scale.op === "mul" ? n * scale.by : n / scale.by;
  return Number.isFinite(out) ? out : null;
}

function timeDims(day: string, parts: readonly TimePart[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of parts) out[p] = p === "Jahr" ? day.slice(0, 4) : p === "Monat" ? monthOf(day) : p === "Zeit" ? weekOf(day) : p === "Tag" ? dayLabel(day) : weekdayOf(day);
  return out;
}

function passes(def: CubeDefinition, row: SourceRow): boolean {
  const f = def.rowFilter;
  if (!f) return true;
  const v = row[f.column];
  if (f.op === "empty") return isEmpty(v);
  if (f.op === "notEmpty") return !isEmpty(v);
  return String(v ?? "").trim() === (f.value ?? "");
}

/** Whether a row belongs to the cube at all (the team selection and the row filter). */
function ownsRow(def: CubeDefinition, row: SourceRow, teamColumn: string | undefined, teams?: readonly string[]): boolean {
  if (teamColumn && teams && !teams.includes(String(row[teamColumn] ?? ""))) return false;
  return passes(def, row);
}

/**
 * Shared row-ownership check (team scope + cube `rowFilter`), reused by
 * `fact-index.ts` so `CubeIndex` and `factsFromRows` always see the exact same rows.
 */
export function rowBelongsToCube(def: CubeDefinition, row: SourceRow, teams?: readonly string[]): boolean {
  const teamColumn = def.columns.find((c) => c.role === "team")?.column;
  return ownsRow(def, row, teamColumn, teams);
}

/** Member properties per dimension key → member key → property key → value. */
export type MemberPropertiesMap = Record<string, Record<string, Record<string, string>>>;

export interface ExtractedCubeData {
  facts: CubeFact[];
  days: string[];
  memberProperties: MemberPropertiesMap;
}

/**
 * Single-pass extraction of facts, distinct days (for time hierarchies) and
 * member properties from source rows. Caches `timeDims(day)` per call so large
 * tables do not allocate redundant Date objects for repeated days.
 */
export function extractCubeData(def: CubeDefinition, rows: SourceRow[], teams?: readonly string[]): ExtractedCubeData {
  const teamColumn = def.columns.find((c) => c.role === "team")?.column;
  const dims = def.columns.filter((c) => c.role === "dimension" && c.key);
  const measures = def.columns.filter((c) => c.role === "measure" && c.key);
  const dates = dateColumns(def);
  const parts = def.timeParts ?? TIME_PARTS;
  const propCols = def.columns.filter((c) => c.role !== "ignore" && c.propertyOf && c.key);

  const plain: CubeFact[] = [];
  const dated: { day: string; fact: CubeFact }[] = [];
  const daySet = new Set<string>();
  const timeCache = new Map<string, Record<string, string>>();
  const memberProperties: MemberPropertiesMap = {};

  const cachedTimeDims = (day: string): Record<string, string> => {
    let hit = timeCache.get(day);
    if (!hit) {
      hit = timeDims(day, parts);
      timeCache.set(day, hit);
    }
    return hit;
  };

  const recordProps = (base: Record<string, string>, row: SourceRow): void => {
    for (const p of propCols) {
      const targetKey = base[p.propertyOf!];
      if (!targetKey) continue;
      const val = readText(row[p.column], p.textPart);
      if (val === null) continue;
      const byMember = memberProperties[p.propertyOf!] ?? (memberProperties[p.propertyOf!] = {});
      const bag = byMember[targetKey] ?? (byMember[targetKey] = {});
      if (!(p.key! in bag)) bag[p.key!] = val;
    }
  };

  for (const row of rows) {
    if (!ownsRow(def, row, teamColumn, teams)) continue;

    const base: Record<string, string> = {};
    if (teamColumn && !isEmpty(row[teamColumn])) base[TEAM_KEY] = String(row[teamColumn]).trim();
    for (const d of dims) {
      const v = readText(row[d.column], d.textPart);
      if (v !== null) base[d.key!] = v;
    }
    if (propCols.length) recordProps(base, row);

    if (dates.length === 0) {
      if (def.rowCount) plain.push({ dims: base, measure: def.rowCount.key, value: 1 });
      for (const m of measures) {
        const v = readNumber(row[m.column], m.scale);
        if (v !== null) plain.push({ dims: base, measure: m.key!, value: v });
      }
      continue;
    }

    for (const d of dates) {
      const day = readDay(row[d.column], d.dateFormat);
      if (!day) continue;
      daySet.add(day);
      const at = { ...base, ...cachedTimeDims(day) };
      if (d.key) dated.push({ day, fact: { dims: at, measure: d.key, value: 1 } });
      for (const m of measures) {
        if (m.bookedBy !== d.column) continue;
        const v = readNumber(row[m.column], m.scale);
        if (v !== null) dated.push({ day, fact: { dims: at, measure: m.key!, value: v } });
      }
    }
  }

  // chronological, so the time dimensions come out in order
  dated.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  return {
    facts: dates.length ? dated.map((d) => d.fact) : plain,
    days: [...daySet],
    memberProperties,
  };
}

/**
 * The facts of a cube from the rows of its source. With `teams` only the rows of
 * those teams count (when the definition has a team column); the caller derives
 * that from the rights of the viewer.
 */
export function factsFromRows(def: CubeDefinition, rows: SourceRow[], teams?: readonly string[]): CubeFact[] {
  return extractCubeData(def, rows, teams).facts;
}

/**
 * The distinct days of the date columns of every row that belongs to the cube
 * (the same selection as `factsFromRows`) – the basis of the time hierarchies.
 */
export function daysFromRows(def: CubeDefinition, rows: SourceRow[], teams?: readonly string[]): string[] {
  const teamColumn = def.columns.find((c) => c.role === "team")?.column;
  const dates = dateColumns(def);
  const out = new Set<string>();
  for (const row of rows) {
    if (!ownsRow(def, row, teamColumn, teams)) continue;
    for (const d of dates) {
      const day = readDay(row[d.column], d.dateFormat);
      if (day) out.add(day);
    }
  }
  return [...out];
}

/** Extracts declarative member properties (columns with `propertyOf`) for each dimension member. */
export function dimensionMemberProperties(def: CubeDefinition, rows: SourceRow[], teams?: readonly string[]): MemberPropertiesMap {
  return extractCubeData(def, rows, teams).memberProperties;
}

/** A node of a dimension hierarchy: a branch (with children) or a real member (a leaf). */
export type HierNode = { key: string; label: string; children?: HierNode[] };

/**
 * The hierarchies of the time levels, derived from the days of the data and
 * keyed by the level's dimension key:
 *
 * - Jahr: the years, flat
 * - Monat: years → months
 * - Zeit:  years → months → weeks (a week is placed under the month of its
 *          first day)
 * - Tag:   years → months → weeks → days
 * - Wochentag: no hierarchy (fixed flat members)
 *
 * `days` may come in any order.
 */
export function timeHierarchies(days: string[], parts: readonly TimePart[]): Record<string, HierNode[]> {
  const sorted = [...new Set(days)].sort();
  if (sorted.length === 0) return {};

  const yearOrder: string[] = [];
  const seenYears = new Set<string>();
  const monthOrder: string[] = [];
  const seenMonths = new Set<string>();
  const weekAnchor = new Map<string, { month: string; year: string }>();
  const daysByWeek = new Map<string, HierNode[]>();

  for (const day of sorted) {
    const year = day.slice(0, 4);
    if (!seenYears.has(year)) {
      seenYears.add(year);
      yearOrder.push(year);
    }
    const month = monthOf(day);
    if (!seenMonths.has(month)) {
      seenMonths.add(month);
      monthOrder.push(month);
    }
    const week = weekOf(day);
    if (!weekAnchor.has(week)) weekAnchor.set(week, { month, year });
    const dayNode = { key: dayLabel(day), label: dayLabel(day) };
    const list = daysByWeek.get(week) ?? [];
    list.push(dayNode);
    daysByWeek.set(week, list);
  }

  const out: Record<string, HierNode[]> = {};

  if (parts.includes("Jahr")) {
    out.Jahr = yearOrder.map((y) => ({ key: y, label: y }));
  }

  if (parts.includes("Monat")) {
    const byYear = new Map<string, HierNode[]>();
    for (const m of monthOrder) {
      const y = m.slice(-4);
      const list = byYear.get(y) ?? [];
      list.push({ key: m, label: m });
      byYear.set(y, list);
    }
    out.Monat = yearOrder.map((y) => ({ key: y, label: y, children: byYear.get(y) ?? [] }));
  }

  if (parts.includes("Zeit")) {
    out.Zeit = monthsToYears(yearOrder, monthOrder, weeksByMonth(weekAnchor, (week) => ({ key: week, label: week })));
  }

  if (parts.includes("Tag")) {
    out.Tag = monthsToYears(yearOrder, monthOrder, weeksByMonth(weekAnchor, (week) => ({ key: week, label: week, children: daysByWeek.get(week) ?? [] })));
  }

  return out;
}

/** The weeks of each month, in the order their first day occurs in the data. */
function weeksByMonth(weekAnchor: Map<string, { month: string; year: string }>, weekNode: (week: string) => HierNode): Map<string, HierNode[]> {
  const weeksByMonth = new Map<string, HierNode[]>();
  for (const [week, anchor] of weekAnchor) {
    const list = weeksByMonth.get(anchor.month) ?? [];
    list.push(weekNode(week));
    weeksByMonth.set(anchor.month, list);
  }
  return weeksByMonth;
}

/** Groups the weeks of each month under its year, in data order. */
function monthsToYears(yearOrder: string[], monthOrder: string[], weeksByMonth: Map<string, HierNode[]>): HierNode[] {
  const monthsByYear = new Map<string, HierNode[]>();
  for (const m of monthOrder) {
    const weeks = weeksByMonth.get(m);
    if (!weeks?.length) continue;
    const y = m.slice(-4);
    const list = monthsByYear.get(y) ?? [];
    list.push({ key: m, label: m, children: weeks });
    monthsByYear.set(y, list);
  }
  return yearOrder.map((y) => ({ key: y, label: y, children: monthsByYear.get(y) ?? [] }));
}

// ── Suggesting a mapping for a new source ────────────────────────────────────

function slug(name: string): string {
  const s = name
    .replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue").replace(/Ä/g, "Ae").replace(/Ö/g, "Oe").replace(/Ü/g, "Ue").replace(/ß/g, "ss")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return (s || "feld").slice(0, 40);
}

function nice(name: string): string {
  const s = name.replace(/[_-]+/g, " ").trim();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** A first mapping from the column names and the values of the first rows. */
export function suggestMapping(columns: string[], rows: SourceRow[]): ColumnMapping[] {
  const sample = rows.slice(0, 200);
  const used = new Set<string>();
  const unique = (k: string): string => {
    let out = k;
    for (let i = 2; used.has(out); i++) out = `${k}_${i}`;
    used.add(out);
    return out;
  };
  const roles = columns.map((column) => {
    const values = sample.map((r) => r[column]).filter((v) => !isEmpty(v));
    const distinct = new Set(values.map(String)).size;
    if (values.length === 0) return "ignore" as const;
    if (values.every((v) => toDay(v) !== null)) return "date" as const;
    if (/^team$/i.test(column)) return "team" as const;
    // ids: (almost) every value is different
    if (/(^|_)id$|nummer|number|key$/i.test(column) && distinct > values.length * 0.9) return "ignore" as const;
    if (values.every((v) => toNumber(v) !== null) && distinct > 6) return "measure" as const;
    return distinct > Math.max(60, values.length * 0.9) ? ("ignore" as const) : ("dimension" as const);
  });
  const firstDate = columns[roles.indexOf("date")];
  return columns.map((column, i): ColumnMapping => {
    const role = roles[i];
    if (role === "ignore" || role === "team") return { column, role };
    const k = unique(slug(column));
    if (role === "date") return { column, role, key: k, label: `Anzahl nach ${nice(column)}` };
    if (role === "measure") return { column, role, key: k, label: nice(column), aggregate: "sum", ...(firstDate ? { bookedBy: firstDate } : {}) };
    return { column, role, key: k, label: nice(column), ...(/name|bearbeiter|mitarbeiter|agent|assignee|person|user/i.test(column) ? { personal: true } : {}) };
  });
}
