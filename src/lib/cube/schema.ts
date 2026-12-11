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

export type CubeAggregate = "sum" | "avg" | "min" | "max" | "distinctCount";

/** v2 display format presets for calculated measures. */
export const MEASURE_FORMAT_KINDS = [
  "default",
  "integer",
  "decimal",
  "intPercent",
  "decPercent",
  "durationHours",
  "durationDays",
  "durationHm",
  "date",
] as const;
export type MeasureFormatKind = (typeof MEASURE_FORMAT_KINDS)[number];

/** Reserved logical dimension key for Measures (v2: Measures is a movable dimension). */
export const MEASURES_DIM = "Measures";
/** Logical dimension key of the unified v2 Time dimension. */
export const TIME_DIM_KEY = "Time";
/** Synthetic member key for the top-level All member of every hierarchy. */
export const ALL_MEMBER_KEY = "__ALL__";
/** Synthetic member key for missing/empty source dimension values (no silent data loss). */
export const NONE_MEMBER_KEY = "__NONE__";
/** Display label of the synthetic `(none)` branch. */
export const NONE_MEMBER_LABEL = "(none)";
/** Key prefix for report-specific calculated measures (avoids collisions with cube measures). */
export const CALCULATED_KEY = /^calc_[a-z0-9_]{1,40}$/;
/** Key prefix for report-specific calculated dimension members (avoids collisions with data values). */
export const CALCULATED_MEMBER_KEY = /^cm_[a-z0-9_]{1,40}$/;

/** One level inside a `CubeHierarchy` (coarsest to finest). */
export interface CubeLevel {
  /** Level key, e.g. "Jahr", "Quartal", "Monat", "Tag", "IsoJahr", "IsoWoche", "Queue". */
  key: string;
  /** Display label of the level. */
  label: string;
  /** Optional source column(s) backing this level. */
  from?: string;
  /** Optional fixed display order of members (e.g. Prioritaet, Wochentag). */
  members?: string[];
  /** Optional display labels for raw member keys. */
  memberLabels?: Record<string, string>;
  /** Optional descriptive attributes attached to members of this level. */
  properties?: { key: string; label: string; from?: string }[];
}

/** One hierarchy of a logical dimension (below the implicit All member). */
export interface CubeHierarchy {
  /** Hierarchy key within its dimension: "default", "weekly", "weekday", "legacy_week". */
  key: string;
  /** Display label ("Default", "Weekly", "Weekday", ...). */
  label: string;
  /** Ordered levels from coarsest to finest. */
  levels: CubeLevel[];
  /** Display label of the synthetic All root member (e.g. "All Time", "All Queue"). */
  allMemberLabel: string;
  /** True for internal v1 compatibility bridges (e.g. `legacy_week`), hidden from UI pickers. */
  hidden?: boolean;
}

/**
 * Logical v2 dimension carrying one or more first-class hierarchies, levels,
 * an All member and `(none)` branch metadata. Coexists alongside the legacy flat
 * `CubeDimension[]` array during the 15b transition.
 */
export interface CubeLogicalDimension {
  /** Logical dimension key, e.g. "Time", "Queue", "Team", "Person". */
  key: string;
  /** Display label of the logical dimension. */
  label: string;
  /** "time" for the unified Time dimension, "category" otherwise. */
  kind: "category" | "time";
  /** Optional visual heading/group in the builder. */
  group?: string;
  /** Optional help text. */
  description?: string;
  /** Key of the default hierarchy (typically "default"). */
  defaultHierarchy: string;
  /** Hierarchies of this dimension (default hierarchy first). */
  hierarchies: CubeHierarchy[];
  /** True when missing source values are grouped under `(none)` instead of dropped. */
  hasNoneBranch: boolean;
  /** Legacy flat dimension keys in `CubeDef.dimensions` that map into this logical dimension. */
  legacyKeys: string[];
}

/** Fixed weekday member order shared by legacy `Wochentag` and v2 `Time/weekday`. */
export const WEEKDAY_MEMBERS: readonly string[] = ["Mo", "Di", "Mi", "Do", "Fr", "Sa", "So"];

/** Standard hierarchies of the unified v2 `Time` dimension. */
export const TIME_HIERARCHY_DEFS: readonly CubeHierarchy[] = [
  {
    key: "default",
    label: "Default",
    allMemberLabel: "All Time",
    levels: [
      { key: "Jahr", label: "Jahr" },
      { key: "Quartal", label: "Quartal" },
      { key: "Monat", label: "Monat" },
      { key: "Tag", label: "Tag" },
    ],
  },
  {
    key: "weekly",
    label: "Weekly",
    allMemberLabel: "All Time",
    levels: [
      { key: "IsoJahr", label: "ISO-Jahr" },
      { key: "IsoWoche", label: "ISO-Woche" },
      { key: "Tag", label: "Tag" },
    ],
  },
  {
    key: "weekday",
    label: "Weekday",
    allMemberLabel: "All Time",
    levels: [{ key: "Wochentag", label: "Wochentag", members: [...WEEKDAY_MEMBERS] }],
  },
  {
    key: "legacy_week",
    label: "Calendar week (legacy)",
    allMemberLabel: "All Time",
    levels: [{ key: "Zeit", label: "Kalenderwoche" }],
    hidden: true,
  },
];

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
  /** Optional v2 display format preset (e.g. `durationHm`, `date`, `decPercent`). */
  formatKind?: MeasureFormatKind;
}

export interface CubeDef {
  /** Cube id used in MDX, e.g. "tickets" → `FROM [tickets]`. */
  id: string;
  /** German label for the UI. */
  label: string;
  description: string;
  dimensions: CubeDimension[];
  /**
   * First-class v2 logical dimensions (hierarchies, levels, All member, `(none)`).
   * Populated by `cubeFromDefinition`; hand-crafted cubes fall back via `cubeLogicalDimensions`.
   */
  logicalDimensions?: CubeLogicalDimension[];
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

const LEGACY_TIME_KEYS = new Set(["Jahr", "Monat", "Zeit", "Tag", "Wochentag"]);

function isLegacyTimeDim(d: CubeDimension): boolean {
  return d.kind === "time" || d.group === "Zeit" || LEGACY_TIME_KEYS.has(d.key);
}

function levelFromDim(d: CubeDimension): CubeLevel {
  return {
    key: d.key,
    label: d.label,
    ...(d.from ? { from: d.from } : {}),
    ...(d.members?.length ? { members: d.members } : {}),
    ...(d.memberLabels ? { memberLabels: d.memberLabels } : {}),
    ...(d.properties?.length ? { properties: d.properties } : {}),
  };
}

/**
 * Derives the v2 logical dimensions (with hierarchies and levels) from the flat
 * `CubeDimension[]` list while keeping the legacy list untouched.
 */
export function buildLogicalDimensions(dimensions: readonly CubeDimension[]): CubeLogicalDimension[] {
  const out: CubeLogicalDimension[] = [];
  const consumed = new Set<string>();
  const byKey = new Map<string, CubeDimension>(dimensions.map((d) => [d.key, d]));

  const timeDims = dimensions.filter(isLegacyTimeDim);
  let timeEmitted = false;

  for (const d of dimensions) {
    if (consumed.has(d.key)) continue;

    if (isLegacyTimeDim(d)) {
      if (!timeEmitted) {
        timeEmitted = true;
        const from = d.from;
        out.push({
          key: TIME_DIM_KEY,
          label: TIME_DIM_KEY,
          kind: "time",
          description: "Zeitdimension mit Standard-, Wochen- und Wochentags-Hierarchie.",
          defaultHierarchy: "default",
          hierarchies: TIME_HIERARCHY_DEFS.map((h) => ({
            ...h,
            levels: h.levels.map((l) => ({ ...l, ...(from ? { from } : {}) })),
          })),
          hasNoneBranch: false,
          legacyKeys: timeDims.map((t) => t.key),
        });
      }
      consumed.add(d.key);
      continue;
    }

    if (d.levels?.length) {
      const dimKey = d.group?.trim() || d.key;
      const dimLabel = d.group?.trim() || d.label;
      const levels: CubeLevel[] = [];
      const legacyKeys: string[] = [];
      for (const l of d.levels) {
        const sub = byKey.get(l.key);
        levels.push(sub ? levelFromDim(sub) : { key: l.key, label: l.label });
        legacyKeys.push(l.key);
        consumed.add(l.key);
      }
      out.push({
        key: dimKey,
        label: dimLabel,
        kind: "category",
        ...(d.description ? { description: d.description } : {}),
        defaultHierarchy: "default",
        hierarchies: [
          {
            key: "default",
            label: "Default",
            allMemberLabel: `All ${dimLabel}`,
            levels,
          },
        ],
        hasNoneBranch: true,
        legacyKeys,
      });
      continue;
    }

    consumed.add(d.key);
    out.push({
      key: d.key,
      label: d.label,
      kind: "category",
      ...(d.group ? { group: d.group } : {}),
      ...(d.description ? { description: d.description } : {}),
      defaultHierarchy: "default",
      hierarchies: [
        {
          key: "default",
          label: "Default",
          allMemberLabel: `All ${d.label}`,
          levels: [levelFromDim(d)],
        },
      ],
      hasNoneBranch: true,
      legacyKeys: [d.key],
    });
  }

  return out;
}

/** Returns the logical v2 dimensions of a cube (deriving them on the fly if absent). */
export function cubeLogicalDimensions(cube: CubeDef): CubeLogicalDimension[] {
  return cube.logicalDimensions ?? buildLogicalDimensions(cube.dimensions);
}

/** Looks up a logical v2 dimension by key (e.g. "Time", "Queue", "Person"). */
export function logicalDimension(cube: CubeDef, key: string): CubeLogicalDimension | undefined {
  return cubeLogicalDimensions(cube).find((d) => d.key === key);
}

/** Looks up a hierarchy on a logical dimension (defaulting to `dim.defaultHierarchy`). */
export function hierarchyOf(dim: CubeLogicalDimension, hierarchyKey?: string): CubeHierarchy | undefined {
  const target = hierarchyKey ?? dim.defaultHierarchy;
  return dim.hierarchies.find((h) => h.key === target);
}

/**
 * Resolves a legacy flat dimension key (e.g. "Zeit", "Monat", "Wochentag",
 * "firstname", "Queue") or a v2 level key (e.g. "Quartal", "IsoWoche") to its
 * logical dimension, hierarchy and level.
 */
export function resolveLegacyDim(
  cube: CubeDef,
  levelKey: string,
): { dim: CubeLogicalDimension; hierarchy: CubeHierarchy; level: CubeLevel } | undefined {
  const dims = cubeLogicalDimensions(cube);
  // Check visible hierarchies first so e.g. "Tag" resolves to Time/default before Time/weekly
  for (const passHidden of [false, true]) {
    for (const dim of dims) {
      for (const hierarchy of dim.hierarchies) {
        if (Boolean(hierarchy.hidden) !== passHidden) continue;
        const level = hierarchy.levels.find((l) => l.key === levelKey);
        if (level) return { dim, hierarchy, level };
      }
    }
  }
  return undefined;
}
