/**
 * Issue #X – logical cube model for the report editor (eazyBI-inspired, OLAP-lite).
 *
 * A cube is a *logical* cube: a schema (dimensions + measures) plus a fact
 * extractor that turns the per-team snapshot into a flat list of facts. The
 * MDX evaluator aggregates those facts at request time – no materialized OLAP
 * store is needed at team-scale data volumes.
 *
 * The design deliberately supports ANY number of cubes: every MDX query
 * references exactly one cube via `FROM [cubeId]`, and a report may embed
 * several such queries. Adding a cube means adding a schema (here) plus a fact
 * extractor (see `facts.ts`) – nothing else changes.
 */

export type CubeAggregate = "sum" | "avg" | "min" | "max";

export interface CubeDimension {
  /** Identifier used in MDX, e.g. "Queue" → `[Queue]`. */
  key: string;
  /** German label for the UI, e.g. "Queue". */
  label: string;
  /**
   * Known members in display order (optional). Dimensions whose members depend
   * on the data (queues, calendar weeks, team members) leave this empty and the
   * evaluator discovers the members from the facts.
   */
  members?: string[];
  /** Optional display labels for member ids that differ from the raw id. */
  memberLabels?: Record<string, string>;
  /** Optional descriptive attributes attached to members of this dimension (e.g. category, SLA). */
  properties?: { key: string; label: string; from?: string }[];
  /** Where the values come from: the source column(s). Shown in the builder and the data model. */
  from?: string;
  /** Heading under which the report builder lists the dimension, e.g. "Zeit". */
  group?: string;
  /** "time" dimensions keep their chronological order and default to line charts. */
  kind?: "category" | "time";
  /** One sentence for the field list of the report builder. */
  description?: string;
  /**
   * The levels of the dimension this one is part of: the time hierarchy, from
   * coarsest to finest (Jahr → Monat → Woche → Tag → Wochentag), or the fields
   * mapped under one dimension name ("Person" → First name, Last name). Set on
   * the FIRST level of the group so the builder can show the group as one
   * dimension (named by `group`) with its levels. The keys are the levels' own
   * dimension keys: a query always names one level, never the group.
   */
  levels?: { key: string; label: string }[];
}

export interface CubeMeasure {
  /** Identifier used in MDX, e.g. "offene" → `{Measures.offene}`. */
  key: string;
  /** German label for the UI, e.g. "Offene Tickets". */
  label: string;
  /**
   * Base measures aggregate the extracted facts (sum | avg). Calculated
   * measures instead carry `calculated` (see below) and need no aggregate.
   */
  aggregate?: CubeAggregate;
  /** Rounding for rendered values (sum: 0, avg: 1). */
  decimals?: number;
  /**
   * Optional arithmetic expression over OTHER measures of the same cube,
   * e.g. `"eingang - geschlossen"` or `"geschlossen / eingang * 100"`.
   * Evaluated AFTER row aggregation (classic MDX semantics), only `+ - * /`
   * and parentheses – parsed by `expr.ts`, never evaluated as code. The
   * expression may reference base AND calculated measures (chaining).
   */
  calculated?: string;
  /** Where the values come from: source column, "Anzahl nach <Datum>" or the formula. */
  from?: string;
  /** Unit shown behind values, e.g. "h" or "%". */
  unit?: string;
  /** One sentence for the field list of the report builder (what is counted, from where). */
  description?: string;
  /**
   * Legacy measures stay queryable (old reports, sample data) but are not offered
   * in the report builder.
   */
  hidden?: boolean;
}

export interface CubeDef {
  /** Cube id used in MDX, e.g. "tickets" → `FROM [tickets]`. */
  id: string;
  /** German label for the UI. */
  label: string;
  description: string;
  dimensions: CubeDimension[];
  measures: CubeMeasure[];
  /**
   * The cube holds per-person data. It may only be queried by someone who may see
   * per-person data in the report's team (`canSeePerPersonIn`), checked on the server.
   */
  perPerson?: boolean;
  /** The source table the cube is built from. */
  source?: { id: string; label: string };
}

/**
 * One aggregate-able row for a cube. Every fact belongs to exactly one measure
 * (`measure`) and carries the dimension members it is recorded against (`dims`).
 * Facts of different grain (per queue, per week, per member) may mix freely in a
 * cube – a dimension the fact does not know is simply absent from its `dims`.
 */
export interface CubeFact {
  dims: Record<string, string>;
  measure: string;
  value: number;
}

export function cubeMeasure(cube: CubeDef, key: string): CubeMeasure | undefined {
  return cube.measures.find((m) => m.key === key);
}

export function cubeDimension(cube: CubeDef, key: string): CubeDimension | undefined {
  return cube.dimensions.find((d) => d.key === key);
}

/**
 * One field of a cube as a result names it: a plain dimension, or one level of a
 * dimension with levels ("Zeit" → Jahr, Monat …; "Person" → First name, Last name).
 */
export interface CubeField {
  /** The key a query names: the key of the dimension, or of the level. */
  key: string;
  /**
   * What the field is called wherever a result is shown: its own label. On an axis
   * stands a level, never a dimension as a whole, so for a level this is the label
   * of the LEVEL ("Firstname", "Depositpaid", "Kalenderwoche").
   */
  label: string;
  /**
   * Name of the dimension the field belongs to ("Person", "Deposit Paid", "Zeit");
   * for a plain dimension its own label. Context for the reader (tooltip of a
   * header cell), never the name of the field.
   */
  dimension: string;
}

/**
 * The dimension with levels a key is a level of: its first level, which carries
 * `levels` and the name of the dimension (`group`). Undefined for a plain dimension.
 */
export function levelsHead(cube: CubeDef, key: string): CubeDimension | undefined {
  return cube.dimensions.find((d) => d.levels?.some((l) => l.key === key));
}

/**
 * How a field on an axis or in a filter is named, wherever a result is shown:
 * table header, page filter, member menu, CSV. ONE rule without an exception –
 * a field is called by its own label:
 *
 * - a plain dimension by its label ("Queue");
 * - a level by the label of the level ("Firstname", "Monat"), also when it is the
 *   only level of its dimension ("Depositpaid", not "Deposit Paid"). The level is
 *   what the author put on the axis; the name of the dimension is its context
 *   (`dimension`: tooltip of the header cell, tile in the builder).
 *
 * eazyBI heads the column of a row dimension with nothing by default and, as an
 * option, with the name of the dimension: there one column holds members of
 * several levels at once. Here every level is a column of its own, so the level
 * names it.
 */
export function cubeField(cube: CubeDef, key: string): CubeField | undefined {
  const dim = cubeDimension(cube, key);
  if (!dim) return undefined;
  const head = levelsHead(cube, key);
  return { key, label: dim.label, dimension: head ? (head.group ?? head.label) : dim.label };
}
