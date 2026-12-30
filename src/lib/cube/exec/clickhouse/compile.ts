/**
 * Pure `CubeQueryV2` + `CubeDefinition` -> `ClickHousePlan` compiler
 * (Spec v2.0, Phase 1 + Phase 2).
 *
 * Supports the full v2 OLAP formula & member surface on ClickHouse:
 *   - Multi-date `ARRAY JOIN` unpivoting, canonical time levels, relative time presets
 *   - Long-range time comparisons (`shift`, `prevPeriod`, `monthAgo*`, `yearAgo*`) over
 *     arbitrary multi-year horizons — even when a `timeFilter` or `Time` member filter is
 *     active on the visible chart (via expanded-window partition-pruned auxiliary SQL)
 *   - Out-of-grid context functions (`tuple`, `parent`, `cumulative`, `movingAvg`, nested combos)
 *   - Aggregate & formula `calculatedMembers` on rows, columns, and page filters
 *
 * Security & parity invariants:
 *   - Every identifier (database, table, column) is checked against `CLICKHOUSE_IDENTIFIER_RE`
 *     and backtick-quoted; invalid identifiers throw before any SQL is emitted.
 *   - Every user/filter/scope value is bound as a `{pN:Type}` parameter (never interpolated).
 *   - `baseScopeClauses` (cube `rowFilter` + mandatory `cubeScope` team filter) are IMMUTABLE
 *     and ALWAYS prepended to `mainQuery` AND every auxiliary query — even `tuple(..., Team=ALL)`
 *     can NEVER leak unauthorized teams.
 *   - Empty-set aggregates return `NULL` (never `0`); empty strings normalize to `NULL` before
 *     `uniqExact` and to `__NONE__` for dimensions.
 *
 * PURE module: no `fs`, no `next/*`, importable from client, server and scripts.
 */

import type { CubeResultField } from "../../axes";
import { TEAM_KEY, type ColumnMapping, type CubeDefinition, type DateFormat, type Scale, type TextPart } from "../../definition";
import { calcRefs, type ExprNode } from "../../expr";
import { memberExprHasAll, memberExprRefs, type CompiledCalculatedMembers } from "../../member-expr";
import {
  ALL_MEMBER_KEY,
  cubeDimension,
  cubeField,
  cubeMeasure,
  hierarchyOf,
  logicalDimension,
  MEASURES_DIM,
  NONE_MEMBER_KEY,
  TIME_DIM_KEY,
  type CubeDef,
} from "../../schema";
import {
  expandDateBoundsForShifts,
  isTimeLevelKey,
  parentTimeLevel,
  resolveRelativeTime,
  resolveTimeFilter,
  timeMemberRange,
  type ShiftUnitLevel,
  type TimeLevelKey,
} from "../../time";
import { CLICKHOUSE_IDENTIFIER_RE, type StoredClickHouseSource } from "../source-schema";
import { CubeQueryError, type ExecutorInput } from "../types";
import {
  buildContextAuxId,
  type AuxQuerySpec,
  type BoundParam,
  type ClickHousePlan,
  type CompiledAxisDim,
  type CompiledBaseMeasure,
  type CompiledCalcMemberAxisItem,
  type CompiledTreeLevel,
  type CompiledTreeSpec,
  type ContextOverrideKeyPart,
  type EventUnpivotSpec,
  type PageFormulaSpec,
  type ParamType,
} from "./plan";

/** Safe ClickHouse column identifier (allows CSV headers with spaces/umlauts; rejects backticks, backslashes, semicolons, control chars). */
const SAFE_CH_COLUMN_RE = /^[^\x00-\x1f`\\;]{1,120}$/;

/** Hard cap on parallel auxiliary ClickHouse queries per CubeQueryV2 (prevents adversarial fan-out). */
const MAX_AUX_QUERIES = 32;

/** Quotes and validates a strict ClickHouse SQL identifier (database/table/alias). */
export function quoteIdent(name: string): string {
  if (!CLICKHOUSE_IDENTIFIER_RE.test(name)) {
    throw new CubeQueryError(
      "E_SOURCE_UNAVAILABLE",
      `Ungültiger SQL-Bezeichner „${name}“ in der Cube-Konfiguration.`,
    );
  }
  return `\`${name}\``;
}

/** Quotes and validates a ClickHouse column identifier (supports arbitrary safe CSV/API column headers). */
export function quoteColumn(name: string): string {
  if (!SAFE_CH_COLUMN_RE.test(name)) {
    throw new CubeQueryError(
      "E_SOURCE_UNAVAILABLE",
      `Ungültiger Spaltenname „${name}“ in der Cube-Konfiguration.`,
    );
  }
  return `\`${name}\``;
}

class ParamBuilder {
  private readonly list: BoundParam[] = [];

  add(type: ParamType, value: string | number | readonly string[]): string {
    const name = `p${this.list.length}`;
    this.list.push({ name, type, value });
    return `{${name}:${type}}`;
  }

  all(): readonly BoundParam[] {
    return this.list;
  }
}

/**
 * Optional map of source column names that are already natively typed in a
 * ClickHouse Silver table (`Nullable(Date32)` / `Nullable(Float64)` / `LowCardinality(String)`).
 * When present, the compiler skips redundant per-row string parsing so ClickHouse
 * can directly exploit the Silver table's sparse primary index and partition pruning.
 */
export type TypedColumnsMap = Readonly<Record<string, "date32" | "float64" | "lowCardinality">>;

/** Translates a source date column into a `Nullable(Date32)` ClickHouse expression. */
export function dateParseExpr(col: string, format?: DateFormat, typedColumns?: TypedColumnsMap): string {
  const q = quoteColumn(col);
  if (typedColumns?.[col] === "date32") return q;
  const s = `nullIf(trimBoth(toString(${q})), '')`;
  switch (format) {
    case "unix":
      return `if(isNull(toInt64OrNull(${s})), CAST(NULL, 'Nullable(Date32)'), toDate32(toDateTime(toInt64OrNull(${s}), 'UTC')))`;
    case "unixms":
      return `if(isNull(toInt64OrNull(${s})), CAST(NULL, 'Nullable(Date32)'), toDate32(toDateTime(intDiv(toInt64OrNull(${s}), 1000), 'UTC')))`;
    case "dmy":
      return `toDate32OrNull(parseDateTimeBestEffortOrNull(${s}, 'UTC'))`;
    case "mdy":
      return `toDate32OrNull(parseDateTimeBestEffortUSOrNull(${s}, 'UTC'))`;
    case "ymd":
    case undefined:
      // Handles native Date/Date32/DateTime/DateTime64/Nullable(Date) and ISO "YYYY-MM-DD..." strings uniformly.
      return `toDate32OrNull(substring(${s}, 1, 10))`;
  }
}

/** Translates a declarative `textPart` transform into a ClickHouse String expression. */
function applyTextPart(strExpr: string, tp: TextPart | undefined, params: ParamBuilder): string {
  if (!tp) return strExpr;
  switch (tp.mode) {
    case "first": {
      const n = Number(tp.arg);
      return `substringUTF8(${strExpr}, 1, ${n})`;
    }
    case "last": {
      const n = Number(tp.arg);
      return `substringUTF8(${strExpr}, -${n})`;
    }
    case "before": {
      const sep = params.add("String", tp.arg);
      return `if(positionUTF8(${strExpr}, ${sep}) > 0, trimBoth(substringUTF8(${strExpr}, 1, positionUTF8(${strExpr}, ${sep}) - 1)), ${strExpr})`;
    }
    case "after": {
      const sep = params.add("String", tp.arg);
      return `if(positionUTF8(${strExpr}, ${sep}) > 0, trimBoth(substringUTF8(${strExpr}, positionUTF8(${strExpr}, ${sep}) + lengthUTF8(${sep}))), '')`;
    }
  }
}

/** Raw normalized dimension text (`String`, missing/empty -> `__NONE__`). */
export function dimKeyExpr(mapping: ColumnMapping, params: ParamBuilder): string {
  const q = quoteColumn(mapping.column);
  const rawStr = `if(isNull(${q}), '', trimBoth(toString(${q})))`;
  const transformed = applyTextPart(rawStr, mapping.textPart, params);
  return `if(${transformed} = '', '${NONE_MEMBER_KEY}', ${transformed})`;
}

/** Raw normalized text for `distinctCount` (`Nullable(String)`, missing/empty -> `NULL`). */
function distinctValExpr(mapping: ColumnMapping, params: ParamBuilder): string {
  const q = quoteColumn(mapping.column);
  const rawStr = `if(isNull(${q}), '', trimBoth(toString(${q})))`;
  const transformed = applyTextPart(rawStr, mapping.textPart, params);
  return `nullIf(${transformed}, '')`;
}

/** Numeric measure expression (`Nullable(Float64)`), applying optional `scale`. */
function numericValExpr(mapping: ColumnMapping, typedColumns?: TypedColumnsMap): string {
  const q = quoteColumn(mapping.column);
  const base =
    typedColumns?.[mapping.column] === "float64"
      ? q
      : `toFloat64OrNull(nullIf(trimBoth(toString(${q})), ''))`;
  const scale: Scale | undefined = mapping.scale;
  if (!scale) return base;
  if (scale.op === "mul") return `(${base} * ${scale.by})`;
  return `(${base} / ${scale.by})`;
}

const CH_MONTHS_ARRAY = "['Jan','Feb','Mär','Apr','Mai','Jun','Jul','Aug','Sep','Okt','Nov','Dez']";
const CH_WEEKDAYS_ARRAY = "['Mo','Di','Mi','Do','Fr','Sa','So']";

/** Exact ClickHouse key + chronological sort expressions for every `TimeLevelKey`. */
export function timeLevelSql(level: TimeLevelKey, eventDateExpr = "_ev.1"): {
  keyExpr: string;
  orderExpr: string;
} {
  switch (level) {
    case "Jahr":
      return {
        keyExpr: `toString(toYear(${eventDateExpr}))`,
        orderExpr: `min(toInt64(toYear(${eventDateExpr})))`,
      };
    case "Quartal":
      return {
        keyExpr: `concat('Q', toString(toQuarter(${eventDateExpr})), ' ', toString(toYear(${eventDateExpr})))`,
        orderExpr: `min(toInt64(toYear(${eventDateExpr})) * 10 + toInt64(toQuarter(${eventDateExpr})))`,
      };
    case "Monat":
      return {
        keyExpr: `concat(${CH_MONTHS_ARRAY}[toMonth(${eventDateExpr})], ' ', toString(toYear(${eventDateExpr})))`,
        orderExpr: `min(toInt64(toYear(${eventDateExpr})) * 100 + toInt64(toMonth(${eventDateExpr})))`,
      };
    case "Tag":
      return {
        keyExpr: `concat(toString(toDayOfMonth(${eventDateExpr})), '. ', ${CH_MONTHS_ARRAY}[toMonth(${eventDateExpr})], '. ', toString(toYear(${eventDateExpr})))`,
        orderExpr: `min(toInt64(toRelativeDayNum(${eventDateExpr})))`,
      };
    case "IsoJahr":
      return {
        keyExpr: `toString(toISOYear(${eventDateExpr}))`,
        orderExpr: `min(toInt64(toISOYear(${eventDateExpr})))`,
      };
    case "IsoWoche":
      return {
        keyExpr: `concat(toString(toISOYear(${eventDateExpr})), '-W', leftPad(toString(toISOWeek(${eventDateExpr})), 2, '0'))`,
        orderExpr: `min(toInt64(toISOYear(${eventDateExpr})) * 100 + toInt64(toISOWeek(${eventDateExpr})))`,
      };
    case "Wochentag":
      return {
        keyExpr: `${CH_WEEKDAYS_ARRAY}[toDayOfWeek(${eventDateExpr})]`,
        orderExpr: `min(toInt64(toDayOfWeek(${eventDateExpr})))`,
      };
    case "Zeit":
      return {
        keyExpr: `concat('KW ', toString(toISOWeek(${eventDateExpr})))`,
        orderExpr: `min(toInt64(toRelativeDayNum(${eventDateExpr})))`,
      };
  }
}

/** Finds the column mapping backing a non-time dimension level key. */
function findDimMapping(def: CubeDefinition, levelKey: string): ColumnMapping | undefined {
  if (levelKey === TEAM_KEY) {
    return def.columns.find((c) => c.role === "team");
  }
  return def.columns.find((c) => c.role === "dimension" && c.key === levelKey);
}

/** Resolves the concrete level key & hierarchy for an axis/page dimension entry. */
function resolveDimLevel(
  cube: CubeDef,
  dimKey: string,
  fixedLevel: string | undefined,
  query: ExecutorInput["query"],
): { level: string; hierarchy: string; isTime: boolean } {
  const spec = query.dimensions[dimKey];
  if (dimKey === TIME_DIM_KEY || isTimeLevelKey(dimKey)) {
    const ld = logicalDimension(cube, TIME_DIM_KEY);
    const hier = ld ? hierarchyOf(ld, spec?.hierarchy) : undefined;
    const level =
      fixedLevel ??
      spec?.drilledLevel ??
      spec?.level ??
      (isTimeLevelKey(dimKey) ? dimKey : undefined) ??
      hier?.levels[0]?.key ??
      "Jahr";
    return { level, hierarchy: hier?.key ?? "default", isTime: true };
  }
  const ld = logicalDimension(cube, dimKey);
  const hier = ld ? hierarchyOf(ld, spec?.hierarchy) : undefined;
  const level = fixedLevel ?? spec?.drilledLevel ?? spec?.level ?? hier?.levels[0]?.key ?? dimKey;
  return { level, hierarchy: hier?.key ?? "default", isTime: false };
}

/** Collects all base measure keys needed to evaluate active measures, rowFilters, top, and sort. */
function collectRequiredBaseMeasures(
  cube: CubeDef,
  activeMeasures: readonly string[],
  calc: ReadonlyMap<string, ExprNode>,
  query: ExecutorInput["query"],
): string[] {
  const seeds = new Set<string>(activeMeasures);
  for (const f of query.rowFilters ?? []) {
    if (f.measure && !f.measure.includes("~")) seeds.add(f.measure);
  }
  if (query.top && !query.top.measure.includes("~")) {
    seeds.add(query.top.measure);
  }
  if (query.sort && query.sort.by !== "label" && !query.sort.by.includes("~")) {
    seeds.add(query.sort.by);
  }

  const base = new Set<string>();
  const visited = new Set<string>();
  const visit = (mk: string): void => {
    if (visited.has(mk)) return;
    visited.add(mk);
    const ast = calc.get(mk);
    if (ast) {
      for (const ref of calcRefs(ast)) visit(ref);
      return;
    }
    const m = cubeMeasure(cube, mk);
    if (m && !m.calculated) {
      base.add(mk);
    }
  };
  for (const s of seeds) visit(s);
  return [...base];
}

/** Compiles one base measure into its ClickHouse aggregate expression(s). */
function compileBaseMeasure(
  def: CubeDefinition,
  cube: CubeDef,
  measureKey: string,
  index: number,
  hasDates: boolean,
  params: ParamBuilder,
  typedColumns?: TypedColumnsMap,
): CompiledBaseMeasure {
  const alias = `m_${index}`;
  const m = cubeMeasure(cube, measureKey);
  if (!m || m.calculated) {
    throw new CubeQueryError("E_UNKNOWN_MEASURE", `Unbekannte Kennzahl „${measureKey}“.`);
  }

  // 1. Row-count measure (non-date cube with `def.rowCount`)
  if (def.rowCount && def.rowCount.key === measureKey) {
    return {
      key: measureKey,
      aggregate: "sum",
      aggExpr: "nullIf(toFloat64(count()), 0)",
      alias,
    };
  }

  // 2. Date-column event-count measure (e.g. `eingang` booked to `eingang_am`)
  const dateCol = def.columns.find((c) => c.role === "date" && c.key === measureKey);
  if (dateCol) {
    const kindParam = params.add("String", dateCol.column);
    return {
      key: measureKey,
      aggregate: "sum",
      aggExpr: `nullIf(toFloat64(countIf(_ev.2 = ${kindParam})), 0)`,
      alias,
    };
  }

  // 3. Regular measure column
  const colMap = def.columns.find((c) => c.role === "measure" && c.key === measureKey);
  if (!colMap) {
    throw new CubeQueryError("E_UNKNOWN_MEASURE", `Keine Quellspalte für Kennzahl „${measureKey}“ gefunden.`);
  }
  const agg = colMap.aggregate ?? "sum";
  const bookedCond = hasDates && colMap.bookedBy ? `_ev.2 = ${params.add("String", colMap.bookedBy)}` : null;

  if (agg === "distinctCount") {
    const val = distinctValExpr(colMap, params);
    const cond = bookedCond ? `${bookedCond} AND isNotNull(${val})` : `isNotNull(${val})`;
    return {
      key: measureKey,
      aggregate: "distinctCount",
      aggExpr: `nullIf(toFloat64(uniqExactIf(${val}, ${cond})), 0)`,
      alias,
    };
  }

  const val = numericValExpr(colMap, typedColumns);
  const cond = bookedCond ? `${bookedCond} AND isNotNull(${val})` : `isNotNull(${val})`;
  const nonNullVal = `coalesce(${val}, 0.0)`;

  switch (agg) {
    case "sum":
      return {
        key: measureKey,
        aggregate: "sum",
        aggExpr: `if(countIf(${cond}) = 0, CAST(NULL, 'Nullable(Float64)'), sumIf(${nonNullVal}, ${cond}))`,
        alias,
      };
    case "avg": {
      const sumExpr = `sumIf(${nonNullVal}, ${cond})`;
      const countExpr = `toFloat64(countIf(${cond}))`;
      return {
        key: measureKey,
        aggregate: "avg",
        aggExpr: `if(countIf(${cond}) = 0, CAST(NULL, 'Nullable(Float64)'), ${sumExpr} / ${countExpr})`,
        alias,
        sumExpr,
        sumAlias: `${alias}_sum`,
        countExpr,
        countAlias: `${alias}_cnt`,
      };
    }
    case "min":
      return {
        key: measureKey,
        aggregate: "min",
        aggExpr: `if(countIf(${cond}) = 0, CAST(NULL, 'Nullable(Float64)'), minIf(${nonNullVal}, ${cond}))`,
        alias,
      };
    case "max":
      return {
        key: measureKey,
        aggregate: "max",
        aggExpr: `if(countIf(${cond}) = 0, CAST(NULL, 'Nullable(Float64)'), maxIf(${nonNullVal}, ${cond}))`,
        alias,
      };
  }
}

/** Builds a parameterized ClickHouse predicate matching one member (regular, aggregate calc member, or Time member). */
function compileSingleMemberPredicate(opts: {
  def: CubeDefinition;
  cube: CubeDef;
  dimKey: string;
  level: string | undefined;
  memberKey: string;
  hasDates: boolean;
  calcMembers: ReadonlyMap<string, CompiledCalculatedMembers>;
  params: ParamBuilder;
}): string {
  const { def, cube, dimKey, memberKey, hasDates, calcMembers, params } = opts;
  const isTime = dimKey === TIME_DIM_KEY || isTimeLevelKey(dimKey);

  // Check aggregate calculated member expansion first
  const compiled = calcMembers.get(dimKey);
  const aggSet = compiled?.aggregates.get(memberKey);
  if (aggSet) {
    const keys = [...aggSet];
    if (keys.length === 0) return "1 = 0";
    const lvl = opts.level ?? logicalDimension(cube, dimKey)?.hierarchies[0]?.levels[0]?.key ?? dimKey;
    if (isTime && hasDates && isTimeLevelKey(lvl)) {
      const tSql = timeLevelSql(lvl, "_ev.1");
      const pKeys = params.add("Array(String)", keys);
      return `${tSql.keyExpr} IN ${pKeys}`;
    }
    const colMap = findDimMapping(def, lvl);
    if (!colMap) return "1 = 0";
    const kExpr = dimKeyExpr(colMap, params);
    const pKeys = params.add("Array(String)", keys);
    return `${kExpr} IN ${pKeys}`;
  }

  if (isTime && hasDates) {
    const tryLevels: TimeLevelKey[] =
      opts.level && isTimeLevelKey(opts.level)
        ? [opts.level]
        : ["Jahr", "Quartal", "Monat", "IsoWoche", "Tag", "Wochentag", "Zeit"];
    for (const lvl of tryLevels) {
      const rg = timeMemberRange(lvl, memberKey);
      if (rg) {
        const pFrom = params.add("String", rg.from);
        const pTo = params.add("String", rg.to);
        return `(_ev.1 >= toDate32(${pFrom}) AND _ev.1 <= toDate32(${pTo}))`;
      }
    }
    if (opts.level && isTimeLevelKey(opts.level)) {
      const tSql = timeLevelSql(opts.level, "_ev.1");
      const pKey = params.add("String", memberKey);
      return `${tSql.keyExpr} = ${pKey}`;
    }
    return "1 = 0";
  }

  const ld = logicalDimension(cube, dimKey);
  const targetLvl = opts.level ?? ld?.hierarchies[0]?.levels[0]?.key ?? dimKey;
  const colMap = findDimMapping(def, targetLvl);
  if (!colMap) {
    throw new CubeQueryError("E_UNKNOWN_LEVEL", `Unbekannte Ebene „${targetLvl}“ im Kontext-Filter.`);
  }
  const kExpr = dimKeyExpr(colMap, params);
  const pKey = params.add("String", memberKey);
  return `${kExpr} = ${pKey}`;
}

interface TaggedWhereClause {
  /** Logical dimension producing this predicate, or `null` for immutable security/cube predicates. */
  readonly dim: string | null;
  readonly sql: string;
}

/** Compiles a `CubeQueryV2` against a ClickHouse `CubeDefinition` into a pure `ClickHousePlan`. */
export function compileClickHousePlan(
  def: CubeDefinition,
  source: Pick<StoredClickHouseSource, "id" | "database" | "table" | "mode"> & {
    typedColumns?: TypedColumnsMap;
  },
  input: ExecutorInput,
): ClickHousePlan {
  const { cube, query, calc, calcMembers, teams, today, budget } = input;
  const typedColumns = source.typedColumns;
  const params = new ParamBuilder();

  // Validate source identifiers eagerly (Spec 5.9.1)
  if (source.database) quoteIdent(source.database);
  quoteIdent(source.table);

  // ── 1. Multi-date ARRAY JOIN unpivot spec ─────────────────────────────────
  const dateCols = def.columns.filter((c) => c.role === "date");
  const hasDates = dateCols.length > 0;
  const unpivot: EventUnpivotSpec | null = hasDates
    ? {
        dateColumns: dateCols.map((dc) => ({
          column: dc.column,
          parseExpr: dateParseExpr(dc.column, dc.dateFormat, typedColumns),
        })),
      }
    : null;

  // ── 2. Measures axis & active measures ────────────────────────────────────
  const measuresAxis: "columns" | "rows" | "pages" = query.rows.some((r) => r.dim === MEASURES_DIM)
    ? "rows"
    : query.pages?.includes(MEASURES_DIM)
      ? "pages"
      : "columns";

  const measuresSpec = query.dimensions[MEASURES_DIM];
  const activeMeasures: string[] =
    measuresSpec?.members && measuresSpec.members.length > 0
      ? measuresSpec.members.filter((m): m is { t: "m"; k: string } => m.t === "m").map((m) => m.k)
      : query.measures;

  // ── 3. Compile row and column non-Measure dimensions ──────────────────────
  const compileAxisList = (
    entries: readonly { dim: string; fixedLevel?: string }[],
    prefix: "r" | "c",
  ): { dims: CompiledAxisDim[]; fields: CubeResultField[] } => {
    const dims: CompiledAxisDim[] = [];
    const fields: CubeResultField[] = [];
    let idx = 0;

    for (const entry of entries) {
      if (entry.dim === MEASURES_DIM) {
        fields.push({
          key: MEASURES_DIM,
          label: MEASURES_DIM,
          dimension: MEASURES_DIM,
          ...(query.compat !== "v1" ? { dim: MEASURES_DIM } : {}),
        });
        continue;
      }
      const isV1 = query.compat === "v1";
      const spec = query.dimensions[entry.dim];
      const ld = logicalDimension(cube, entry.dim);
      const hier = ld ? hierarchyOf(ld, spec?.hierarchy) ?? ld.hierarchies[0] : undefined;
      const resolved = resolveDimLevel(cube, entry.dim, entry.fixedLevel, query);
      const dimDef = cubeDimension(cube, resolved.level) ?? cubeDimension(cube, entry.dim);
      const fld = cubeField(cube, resolved.level) ?? cubeField(cube, entry.dim);
      const queryLabels = query.memberLabels?.[resolved.level] ?? query.memberLabels?.[entry.dim] ?? {};
      const memberLabels: Record<string, string> = {
        ...(dimDef?.memberLabels ?? {}),
        ...queryLabels,
      };

      const effMode = spec?.mode ?? "all";
      const expandedSet = new Set(spec?.expanded ?? []);
      const hiddenParentSet = new Set(spec?.hiddenParents ?? []);
      const allExpanded = Boolean(spec?.expandAll || expandedSet.has(ALL_MEMBER_KEY));
      const allHidden = hiddenParentSet.has(ALL_MEMBER_KEY);
      const hasDrilled = Boolean(spec?.drilledLevel);
      const isMembersAllOnly =
        effMode === "members" &&
        !hasDrilled &&
        Boolean(spec?.members?.length) &&
        spec!.members!.every((m) => m.t === "all");

      const allMemberLabel =
        query.memberLabels?.[entry.dim]?.[ALL_MEMBER_KEY] ??
        hier?.allMemberLabel ??
        `All ${ld?.label ?? dimDef?.label ?? entry.dim}`;

      // Multi-level tree expansion detection (native v2, non-fixedLevel, hierarchy with >= 2 levels)
      const hasMultiLevelHier = !isV1 && !entry.fixedLevel && Boolean(hier && hier.levels.length > 1);
      const hasDeeperExpand =
        hasMultiLevelHier &&
        (Boolean(spec?.expandAll) || [...expandedSet].some((p) => p !== ALL_MEMBER_KEY));

      let compiledTree: CompiledTreeSpec | undefined;
      let effectiveLevel = resolved.level;
      let keyExpr = "";
      let orderExpr = "";
      let parentLevel: string | undefined;
      let parentKeyExpr: string | undefined;
      let parentAlias: string | undefined;

      if (hasDeeperExpand && hier) {
        if (resolved.isTime && !hasDates) {
          throw new CubeQueryError(
            "E_UNKNOWN_DIMENSION",
            `Zeit-Dimension „${resolved.level}“ erfordert mindestens eine Datumsspalte im Cube.`,
          );
        }

        // Determine startDepth (0 = __ALL__, 1..K = hierarchy level depth)
        let startDepth = 0;
        let selectedRoots: { level?: string; key: string }[] | undefined;
        if (spec?.drilledLevel) {
          const di = hier.levels.findIndex((l) => l.key === spec.drilledLevel);
          startDepth = di >= 0 ? di + 1 : 1;
        } else if (effMode === "level") {
          const li = hier.levels.findIndex((l) => l.key === resolved.level);
          startDepth = li >= 0 ? li + 1 : 1;
        } else if (effMode === "members" && !spec?.members?.some((m) => m.t === "all")) {
          const mRefs = (spec?.members ?? []).filter((m): m is { t: "m"; k: string; l?: string } => m.t === "m");
          selectedRoots = mRefs.map((m) => ({ ...(m.l ? { level: m.l } : {}), key: m.k }));
          let minD = hier.levels.length;
          for (const mr of mRefs) {
            const li = mr.l ? hier.levels.findIndex((l) => l.key === mr.l) : -1;
            if (li >= 0) minD = Math.min(minD, li + 1);
            else if (spec?.level) {
              const sli = hier.levels.findIndex((l) => l.key === spec.level);
              if (sli >= 0) minD = Math.min(minD, sli + 1);
            } else {
              minD = 1;
            }
          }
          startDepth = mRefs.length > 0 ? Math.max(1, minD) : 1;
        }

        // Determine deepest level required by `expandAll` or `expandedSet`
        let maxDepth = Math.max(1, startDepth);
        if (spec?.expandAll) {
          maxDepth = hier.levels.length;
        } else {
          for (const p of expandedSet) {
            const pDepth = p === ALL_MEMBER_KEY ? 0 : p.split("/").length;
            maxDepth = Math.max(maxDepth, Math.min(hier.levels.length, pDepth + 1));
          }
        }

        const treeLevels: CompiledTreeLevel[] = [];
        for (let li = 0; li < maxDepth; li++) {
          const hLvl = hier.levels[li]!;
          const lvlDimDef = cubeDimension(cube, hLvl.key);
          const lvlQueryLabels = query.memberLabels?.[hLvl.key] ?? query.memberLabels?.[entry.dim] ?? {};
          const lvlMemberLabels: Record<string, string> = {
            ...(lvlDimDef?.memberLabels ?? {}),
            ...lvlQueryLabels,
          };
          let lkExpr: string;
          let loExpr: string;
          if (resolved.isTime && isTimeLevelKey(hLvl.key)) {
            const tSql = timeLevelSql(hLvl.key, "_ev.1");
            lkExpr = tSql.keyExpr;
            loExpr = tSql.orderExpr;
          } else {
            const colMap = findDimMapping(def, hLvl.key);
            if (!colMap) {
              throw new CubeQueryError(
                "E_UNKNOWN_DIMENSION",
                `Keine Quellspalte für Dimension „${hLvl.key}“ gefunden.`,
              );
            }
            lkExpr = dimKeyExpr(colMap, params);
            loExpr = hasDates ? `min(toInt64(toRelativeDayNum(_ev.1)))` : `min(${lkExpr})`;
          }
          const isDeepest = li === maxDepth - 1;
          treeLevels.push({
            level: hLvl.key,
            keyExpr: lkExpr,
            orderExpr: loExpr,
            alias: isDeepest ? `${prefix}_${idx}` : `${prefix}_${idx}_t${li}`,
            orderAlias: isDeepest ? `${prefix}o_${idx}` : `${prefix}o_${idx}_t${li}`,
            ...(lvlDimDef?.members?.length ? { fixedMembers: lvlDimDef.members } : {}),
            memberLabels: lvlMemberLabels,
          });
        }

        const deepest = treeLevels[treeLevels.length - 1]!;
        effectiveLevel = deepest.level;
        keyExpr = deepest.keyExpr;
        orderExpr = deepest.orderExpr;

        compiledTree = {
          levels: treeLevels,
          startDepth,
          totalLevels: hier.levels.length,
          expandedPaths: [...expandedSet],
          hiddenParents: [...hiddenParentSet],
          expandAll: Boolean(spec?.expandAll),
          allMemberLabel,
          ...(selectedRoots ? { selectedRoots } : {}),
        };
      }

      const isAllOnly =
        !compiledTree &&
        !isV1 &&
        !entry.fixedLevel &&
        !hasDrilled &&
        ((effMode === "all" && !allExpanded) || (isMembersAllOnly && !allExpanded));

      const includeAllParent =
        !compiledTree &&
        !isV1 &&
        !entry.fixedLevel &&
        !hasDrilled &&
        ((effMode === "all" && allExpanded && !allHidden) || (isMembersAllOnly && allExpanded && !allHidden));

      if (!compiledTree) {
        if (isAllOnly) {
          keyExpr = `'${ALL_MEMBER_KEY}'`;
          orderExpr = "0";
        } else if (resolved.isTime) {
          if (!hasDates) {
            throw new CubeQueryError(
              "E_UNKNOWN_DIMENSION",
              `Zeit-Dimension „${resolved.level}“ erfordert mindestens eine Datumsspalte im Cube.`,
            );
          }
          const tSql = timeLevelSql(resolved.level as TimeLevelKey, "_ev.1");
          keyExpr = tSql.keyExpr;
          orderExpr = tSql.orderExpr;
        } else {
          const colMap = findDimMapping(def, resolved.level);
          if (!colMap) {
            throw new CubeQueryError(
              "E_UNKNOWN_DIMENSION",
              `Keine Quellspalte für Dimension „${resolved.level}“ gefunden.`,
            );
          }
          keyExpr = dimKeyExpr(colMap, params);
          orderExpr = hasDates
            ? `min(toInt64(toRelativeDayNum(_ev.1)))`
            : `min(${keyExpr})`;

          // Check if this non-Time level has a parent level inside its hierarchy (e.g. Country -> City)
          if (hier && hier.levels.length > 1) {
            const lvlIdx = hier.levels.findIndex((l) => l.key === resolved.level);
            if (lvlIdx > 0) {
              const pLvl = hier.levels[lvlIdx - 1]?.key;
              const pCol = pLvl ? findDimMapping(def, pLvl) : undefined;
              if (pLvl && pCol) {
                parentLevel = pLvl;
                parentKeyExpr = dimKeyExpr(pCol, params);
                parentAlias = `${prefix}p_${idx}`;
              }
            }
          }
        }
      }

      const effLvlIdx = hier ? hier.levels.findIndex((l) => l.key === effectiveLevel) : -1;
      const isExpandableLevel =
        !isV1 && !entry.fixedLevel && Boolean(hier && effLvlIdx >= 0 && effLvlIdx < hier.levels.length - 1);
      const levelDepth = isV1
        ? 0
        : isAllOnly
          ? 0
          : hier && effLvlIdx >= 0
            ? effLvlIdx + 1
            : includeAllParent
              ? 1
              : 0;

      const fieldLabel = fld?.label ?? dimDef?.label ?? resolved.level;
      const field: CubeResultField =
        !isV1 && (isAllOnly || includeAllParent || (compiledTree && compiledTree.startDepth === 0)) && ld
          ? { key: ld.key, label: ld.label, dimension: ld.label, dim: entry.dim }
          : {
              key: resolved.level,
              label: fieldLabel,
              dimension: fld?.dimension ?? dimDef?.group ?? fieldLabel,
              ...(!isV1 ? { dim: entry.dim } : {}),
            };

      fields.push(field);
      dims.push({
        dim: entry.dim,
        level: isAllOnly ? ALL_MEMBER_KEY : effectiveLevel,
        hierarchy: resolved.hierarchy,
        keyExpr,
        orderExpr,
        isTime: !isAllOnly && resolved.isTime,
        ...(dimDef?.members?.length ? { fixedMembers: dimDef.members } : {}),
        memberLabels,
        alias: `${prefix}_${idx}`,
        orderAlias: `${prefix}o_${idx}`,
        field,
        ...(isAllOnly ? { isAllOnly: true, allMemberLabel } : {}),
        ...(includeAllParent ? { includeAllParent: true, allMemberLabel } : {}),
        ...(isExpandableLevel ? { isExpandableLevel: true } : {}),
        ...(levelDepth > 0 ? { levelDepth } : {}),
        ...(compiledTree ? { tree: compiledTree } : {}),
        ...(parentLevel && parentKeyExpr && parentAlias ? { parentLevel, parentKeyExpr, parentAlias } : {}),
      });
      idx++;
    }

    return { dims, fields };
  };

  const rowsCompiled = compileAxisList(query.rows, "r");
  const colsCompiled = compileAxisList(query.columns, "c");
  const nonMeasureColField = colsCompiled.fields.find((f) => f.key !== MEASURES_DIM);

  // ── 4. Tagged WHERE predicates (rowFilter + cubeScope + dim filters + timeFilter) ─
  const taggedWhere: TaggedWhereClause[] = [];
  const baseScopeClauses: string[] = [];
  const pageFormulas: PageFormulaSpec[] = [];

  // Track visible Time bounds so expanded-window `shift` queries preserve Silver Date32 partition pruning
  let visibleTimeBounds: { from?: string; to?: string } | null = null;
  let visibleTimeBoundsUnbounded = false;
  const noteTimeRange = (from?: string, to?: string) => {
    if (!from && !to) {
      visibleTimeBoundsUnbounded = true;
      return;
    }
    if (!visibleTimeBounds) {
      visibleTimeBounds = { ...(from ? { from } : {}), ...(to ? { to } : {}) };
    } else {
      if (from && (!visibleTimeBounds.from || from < visibleTimeBounds.from)) visibleTimeBounds.from = from;
      if (to && (!visibleTimeBounds.to || to > visibleTimeBounds.to)) visibleTimeBounds.to = to;
    }
  };

  // 4a. Cube definition `rowFilter` (IMMUTABLE: dim = null)
  if (def.rowFilter) {
    const qCol = quoteColumn(def.rowFilter.column);
    const trimmed = `trimBoth(toString(${qCol}))`;
    if (def.rowFilter.op === "empty") {
      const c = `(isNull(${qCol}) OR ${trimmed} = '')`;
      taggedWhere.push({ dim: null, sql: c });
      baseScopeClauses.push(c);
    } else if (def.rowFilter.op === "notEmpty") {
      const c = `(isNotNull(${qCol}) AND ${trimmed} != '')`;
      taggedWhere.push({ dim: null, sql: c });
      baseScopeClauses.push(c);
    } else if (def.rowFilter.op === "equals") {
      const pVal = params.add("String", def.rowFilter.value ?? "");
      const c = `(isNotNull(${qCol}) AND ${trimmed} = ${pVal})`;
      taggedWhere.push({ dim: null, sql: c });
      baseScopeClauses.push(c);
    }
  }

  // 4b. Mandatory `cubeScope` team filter (IMMUTABLE: dim = null — NEVER bypassed by tuple/shift/parent!)
  if (teams !== null) {
    const teamCol = def.columns.find((c) => c.role === "team");
    if (teamCol) {
      if (teams.length === 0) {
        taggedWhere.push({ dim: null, sql: "1 = 0" });
        baseScopeClauses.push("1 = 0");
      } else {
        const expr = dimKeyExpr(teamCol, params);
        const pTeams = params.add("Array(String)", [...teams]);
        const c = `${expr} IN ${pTeams}`;
        taggedWhere.push({ dim: null, sql: c });
        baseScopeClauses.push(c);
      }
    }
  }

  // 4c. Dimension member filters & timeFilter across `query.dimensions`
  for (const [dimKey, spec] of Object.entries(query.dimensions)) {
    if (dimKey === MEASURES_DIM) continue;
    const isTime = dimKey === TIME_DIM_KEY || isTimeLevelKey(dimKey);
    const logicalDimKey = isTime ? TIME_DIM_KEY : dimKey;
    const compiledCm = calcMembers.get(logicalDimKey);

    if (spec.timeFilter) {
      if (!hasDates) {
        throw new CubeQueryError("E_UNKNOWN_DIMENSION", "Zeitfilter erfordert eine Datumsspalte im Cube.");
      }
      const bounds = resolveTimeFilter(spec.timeFilter, today);
      noteTimeRange(bounds.from, bounds.to);
      if (bounds.from) {
        const pFrom = params.add("String", bounds.from);
        taggedWhere.push({ dim: TIME_DIM_KEY, sql: `_ev.1 >= toDate32(${pFrom})` });
      }
      if (bounds.to) {
        const pTo = params.add("String", bounds.to);
        taggedWhere.push({ dim: TIME_DIM_KEY, sql: `_ev.1 <= toDate32(${pTo})` });
      }
    }

    const memberFilterLists: Array<{ refs: typeof spec.members; isPage: boolean }> = [];
    if (spec.mode === "members" && spec.members && spec.members.length > 0) {
      memberFilterLists.push({ refs: spec.members, isPage: false });
    }
    if (spec.page?.members && spec.page.members.length > 0) {
      memberFilterLists.push({ refs: spec.page.members, isPage: true });
    }

    for (const { refs, isPage } of memberFilterLists) {
      if (!refs || refs.length === 0) continue;
      const hasAll = refs.some((m) => m.t === "all");
      if (hasAll) continue;

      const resolved = resolveDimLevel(cube, dimKey, undefined, query);

      // Page formula calculated member: evaluated in GridReader instead of filtering `mainQuery`
      if (isPage && compiledCm && refs.length === 1 && refs[0]?.t === "cm" && compiledCm.exprs.has(refs[0].k)) {
        pageFormulas.push({
          dim: logicalDimKey,
          hierarchy: resolved.hierarchy,
          level: resolved.level,
          key: refs[0].k,
        });
        continue;
      }

      const orParts: string[] = [];
      const exactByLevel = new Map<string, string[]>();
      for (const ref of refs) {
        if (ref.t === "rel") {
          if (!hasDates) continue;
          const rg = resolveRelativeTime(ref.id, today);
          noteTimeRange(rg.from, rg.to);
          const pFrom = params.add("String", rg.from);
          const pTo = params.add("String", rg.to);
          orParts.push(`(_ev.1 >= toDate32(${pFrom}) AND _ev.1 <= toDate32(${pTo}))`);
        } else if (ref.t === "cm") {
          // Formula calculated member selected on axis: skip in SQL WHERE (evaluated synthetically)
          if (compiledCm?.exprs.has(ref.k)) continue;

          // Aggregate calculated member: expand into its leaf member keys
          const aggLeaves = compiledCm?.aggregates.get(ref.k);
          if (aggLeaves) {
            const targetLevel = resolved.level;
            const arr = exactByLevel.get(targetLevel) ?? [];
            for (const leaf of aggLeaves) arr.push(leaf);
            exactByLevel.set(targetLevel, arr);
            continue;
          }
        } else if (ref.t === "m") {

          const targetLevel = ref.l ?? resolved.level;
          if (isTime && hasDates) {
            const rg = timeMemberRange(targetLevel, ref.k);
            if (rg) {
              noteTimeRange(rg.from, rg.to);
              const pFrom = params.add("String", rg.from);
              const pTo = params.add("String", rg.to);
              orParts.push(`(_ev.1 >= toDate32(${pFrom}) AND _ev.1 <= toDate32(${pTo}))`);
              continue;
            }
            visibleTimeBoundsUnbounded = true;
          }
          const arr = exactByLevel.get(targetLevel) ?? [];
          arr.push(ref.k);
          exactByLevel.set(targetLevel, arr);
        }
      }

      for (const [lvl, keys] of exactByLevel) {
        if (isTime && hasDates && isTimeLevelKey(lvl)) {
          const tSql = timeLevelSql(lvl, "_ev.1");
          const pKeys = params.add("Array(String)", keys);
          orParts.push(`${tSql.keyExpr} IN ${pKeys}`);
        } else {
          const colMap = findDimMapping(def, lvl);
          if (!colMap) {
            throw new CubeQueryError("E_UNKNOWN_LEVEL", `Unbekannte Ebene „${lvl}“ im Filter.`);
          }
          const kExpr = dimKeyExpr(colMap, params);
          const pKeys = params.add("Array(String)", keys);
          orParts.push(`${kExpr} IN ${pKeys}`);
        }
      }

      // If the user ONLY selected formula calculated member(s) on an axis (e.g. only `[cm_diff]`),
      // `orParts` is empty — add `1 = 0` so `mainRows` stays clean while `cm_ref` aux queries supply its refs!
      if (orParts.length > 0) {
        taggedWhere.push({
          dim: logicalDimKey,
          sql: orParts.length === 1 ? orParts[0]! : `(${orParts.join(" OR ")})`,
        });
      } else {
        taggedWhere.push({ dim: logicalDimKey, sql: "1 = 0" });
      }
    }
  }

  const whereClauses = taggedWhere.map((w) => w.sql);

  // ── 5. Compile required base measures ─────────────────────────────────────
  const requiredBaseKeys = collectRequiredBaseMeasures(cube, activeMeasures, calc, query);
  const baseMeasures = requiredBaseKeys.map((mk, idx) =>
    compileBaseMeasure(def, cube, mk, idx, hasDates, params, typedColumns),
  );
  const hasDistinctCount = baseMeasures.some((m) => m.aggregate === "distinctCount");
  const showTotalRow = query.totals?.rows !== false;
  const showTotalColumn = Boolean(query.totals?.columns && colsCompiled.dims.length > 0);
  const hasAllParent =
    rowsCompiled.dims.some((d) => d.includeAllParent) || colsCompiled.dims.some((d) => d.includeAllParent);
  const needsDistinctRollups = hasDistinctCount && (showTotalRow || showTotalColumn || hasAllParent);

  // ── 6. Phase 2: Auxiliary queries for `shift`, `parent`, `tuple`, `calculatedMembers` ─
  const auxMap = new Map<string, AuxQuerySpec>();
  const registerAux = (spec: AuxQuerySpec): void => {
    if (auxMap.has(spec.id)) return;
    if (auxMap.size >= MAX_AUX_QUERIES) {
      throw new CubeQueryError(
        "E_QUERY_LIMIT",
        `Die Abfrage erfordert zu viele parallele Kontext-Berechnungen (maximal ${MAX_AUX_QUERIES}). Bitte die Anzahl verschachtelter tuple/shift/parent-Funktionen reduzieren.`,
      );
    }
    auxMap.set(spec.id, spec);
  };

  const hasTimeFilter = taggedWhere.some((w) => w.dim === TIME_DIM_KEY);
  const timeAxisDim =
    rowsCompiled.dims.find((d) => d.isTime) ?? colsCompiled.dims.find((d) => d.isTime);
  const timeAxisLevel =
    timeAxisDim && isTimeLevelKey(timeAxisDim.level) ? (timeAxisDim.level as TimeLevelKey) : undefined;

  // Collect all shift specs across `query.calcs` (monthAgo*/yearAgo*) + calculated measure ASTs
  const shiftSpecs: Array<{ unit?: ShiftUnitLevel; offset: number }> = [];
  for (const c of query.calcs ?? []) {
    if (c.fn === "monthAgo" || c.fn === "monthAgoChange" || c.fn === "monthAgoChangePct") {
      shiftSpecs.push({ unit: "Monat", offset: -1 });
    } else if (c.fn === "yearAgo" || c.fn === "yearAgoChange" || c.fn === "yearAgoChangePct") {
      shiftSpecs.push({ unit: "Jahr", offset: -1 });
    }
  }

  // Helper: build WHERE clauses for an auxiliary query dropping user filters for `droppedDims`,
  // while ALWAYS preserving immutable `dim === null` (`rowFilter` + `cubeScope` teams).
  const buildAuxWhere = (
    droppedDims: ReadonlySet<string>,
    extraClauses: readonly string[],
    useExpandedTime: boolean,
  ): string[] => {
    const out: string[] = [];
    for (const w of taggedWhere) {
      if (w.dim === null) {
        out.push(w.sql);
      } else if (!droppedDims.has(w.dim)) {
        out.push(w.sql);
      }
    }
    // When `Time` was dropped for a `shift` and visible bounds are finite, re-apply expanded bounds
    // so ClickHouse Silver `Date32` partition pruning remains active across multi-year horizons!
    if (useExpandedTime && droppedDims.has(TIME_DIM_KEY) && visibleTimeBounds && !visibleTimeBoundsUnbounded && shiftSpecs.length > 0) {
      const expanded = expandDateBoundsForShifts(visibleTimeBounds, shiftSpecs, timeAxisLevel);
      if (expanded.from) {
        const pFrom = params.add("String", expanded.from);
        out.push(`_ev.1 >= toDate32(${pFrom})`);
      }
      if (expanded.to) {
        const pTo = params.add("String", expanded.to);
        out.push(`_ev.1 <= toDate32(${pTo})`);
      }
    }
    for (const ex of extraClauses) out.push(ex);
    return out;
  };

  // Helper: build an `AuxQuerySpec` for a normalized set of context overrides + optional `shiftedTime`
  const compileContextAux = (
    overrides: readonly ContextOverrideKeyPart[],
    shiftedTime: boolean,
  ): string => {
    const effectiveShift = Boolean(shiftedTime && hasTimeFilter);
    const id = buildContextAuxId(overrides, effectiveShift);
    if (auxMap.has(id)) return id;

    const droppedDims = new Set<string>();
    if (effectiveShift) droppedDims.add(TIME_DIM_KEY);

    const fixedDimKeys = new Set<string>();
    const parentLevelByDim = new Map<string, string>();
    const extraWhere: string[] = [];

    for (const ov of overrides) {
      droppedDims.add(ov.dim);
      if (ov.kind === "all") {
        fixedDimKeys.add(ov.dim);
      } else if (ov.kind === "member") {
        fixedDimKeys.add(ov.dim);
        extraWhere.push(
          compileSingleMemberPredicate({
            def,
            cube,
            dimKey: ov.dim,
            level: ov.level,
            memberKey: ov.member,
            hasDates,
            calcMembers,
            params,
          }),
        );
      } else if (ov.kind === "parentLevel") {
        parentLevelByDim.set(ov.dim, ov.level);
      }
    }

    const transformAxisDims = (dims: readonly CompiledAxisDim[]): CompiledAxisDim[] => {
      const out: CompiledAxisDim[] = [];
      for (const d of dims) {
        if (fixedDimKeys.has(d.dim)) continue;
        const pLvl = parentLevelByDim.get(d.dim);
        if (pLvl) {
          if (d.isTime && isTimeLevelKey(pLvl)) {
            const tSql = timeLevelSql(pLvl, "_ev.1");
            out.push({
              ...d,
              level: pLvl,
              keyExpr: tSql.keyExpr,
              orderExpr: tSql.orderExpr,
              isAllOnly: false,
            });
          } else {
            const pCol = findDimMapping(def, pLvl);
            if (pCol) {
              const pExpr = dimKeyExpr(pCol, params);
              out.push({
                ...d,
                level: pLvl,
                keyExpr: pExpr,
                orderExpr: `min(${pExpr})`,
                isAllOnly: false,
              });
            }
          }
        } else {
          out.push(d);
        }
      }
      return out;
    };

    registerAux({
      id,
      kind: "context",
      rowDims: transformAxisDims(rowsCompiled.dims),
      colDims: transformAxisDims(colsCompiled.dims),
      whereClauses: buildAuxWhere(droppedDims, extraWhere, effectiveShift),
      baseMeasures,
      maxRows: budget.maxCells + 1,
    });
    return id;
  };

  // Walk active calculated measure ASTs recursively to discover ALL `shift`, `parent`, and `tuple` contexts!
  const resolveParentOverride = (targetDim: string): ContextOverrideKeyPart => {
    const axisDim =
      rowsCompiled.dims.find((d) => d.dim === targetDim) ??
      colsCompiled.dims.find((d) => d.dim === targetDim);
    if (!axisDim || axisDim.isAllOnly) {
      return { dim: targetDim, kind: "all" };
    }
    if (axisDim.isTime && isTimeLevelKey(axisDim.level)) {
      const pLvl = parentTimeLevel(axisDim.level, axisDim.hierarchy);
      if (pLvl) return { dim: targetDim, kind: "parentLevel", level: pLvl };
      return { dim: targetDim, kind: "all" };
    }
    if (axisDim.parentLevel) {
      return { dim: targetDim, kind: "parentLevel", level: axisDim.parentLevel };
    }
    return { dim: targetDim, kind: "all" };
  };

  const mergeOverride = (
    cur: readonly ContextOverrideKeyPart[],
    next: ContextOverrideKeyPart,
  ): ContextOverrideKeyPart[] => {
    return [...cur.filter((o) => o.dim !== next.dim), next];
  };

  // Pass 1: collect all `shiftSpecs` first so `expandDateBoundsForShifts` knows the full horizon!
  const visitedForShifts = new Set<string>();
  const collectShifts = (node: ExprNode): void => {
    switch (node.type) {
      case "num":
        return;
      case "ref": {
        if (visitedForShifts.has(node.key)) return;
        visitedForShifts.add(node.key);
        const sub = calc.get(node.key);
        if (sub) collectShifts(sub);
        return;
      }
      case "neg":
      case "not":
      case "isEmpty":
        collectShifts(node.arg);
        return;
      case "bin":
      case "cmp":
      case "logic":
        collectShifts(node.left);
        collectShifts(node.right);
        return;
      case "call":
        for (const a of node.args) collectShifts(a);
        return;
      case "if":
        collectShifts(node.cond);
        collectShifts(node.thenExpr);
        collectShifts(node.elseExpr);
        return;
      case "shift":
        shiftSpecs.push({ ...(node.unit ? { unit: node.unit } : {}), offset: node.offset });
        collectShifts(node.expr);
        return;
      case "tuple":
      case "parent":
      case "cumulative":
      case "movingAvg":
        collectShifts(node.expr);
        return;
    }
  };
  for (const mk of activeMeasures) {
    const ast = calc.get(mk);
    if (ast) collectShifts(ast);
  }
  for (const f of query.rowFilters ?? []) {
    if (f.measure && !f.measure.includes("~")) {
      const ast = calc.get(f.measure);
      if (ast) collectShifts(ast);
    }
  }
  if (query.top && !query.top.measure.includes("~")) {
    const ast = calc.get(query.top.measure);
    if (ast) collectShifts(ast);
  }
  if (query.sort && query.sort.by !== "label" && !query.sort.by.includes("~")) {
    const ast = calc.get(query.sort.by);
    if (ast) collectShifts(ast);
  }

  // If any shift exists AND `mainQuery` has a Time filter, emit the base expanded-window shift query!
  let shiftAuxId: string | undefined;
  if (shiftSpecs.length > 0 && hasTimeFilter && hasDates) {
    shiftAuxId = "shift:base";
    registerAux({
      id: shiftAuxId,
      kind: "shift",
      rowDims: rowsCompiled.dims,
      colDims: colsCompiled.dims,
      whereClauses: buildAuxWhere(new Set([TIME_DIM_KEY]), [], true),
      baseMeasures,
      maxRows: budget.maxCells + 1,
    });
  }

  // Pass 2: walk ASTs with inherited `(overrides, shiftedTime)` to compile all `tuple` / `parent` / nested `shift` queries
  const walkExprContexts = (
    node: ExprNode,
    overrides: readonly ContextOverrideKeyPart[],
    shiftedTime: boolean,
    visiting: Set<string>,
  ): void => {
    switch (node.type) {
      case "num":
        return;
      case "ref": {
        if (visiting.has(node.key)) return;
        const sub = calc.get(node.key);
        if (sub) {
          visiting.add(node.key);
          walkExprContexts(sub, overrides, shiftedTime, visiting);
          visiting.delete(node.key);
        }
        return;
      }
      case "neg":
      case "not":
      case "isEmpty":
        walkExprContexts(node.arg, overrides, shiftedTime, visiting);
        return;
      case "bin":
      case "cmp":
      case "logic":
        walkExprContexts(node.left, overrides, shiftedTime, visiting);
        walkExprContexts(node.right, overrides, shiftedTime, visiting);
        return;
      case "call":
        for (const a of node.args) walkExprContexts(a, overrides, shiftedTime, visiting);
        return;
      case "if":
        walkExprContexts(node.cond, overrides, shiftedTime, visiting);
        walkExprContexts(node.thenExpr, overrides, shiftedTime, visiting);
        walkExprContexts(node.elseExpr, overrides, shiftedTime, visiting);
        return;
      case "cumulative":
      case "movingAvg":
        walkExprContexts(node.expr, overrides, shiftedTime, visiting);
        return;
      case "shift": {
        const nextShifted = true;
        if (overrides.length > 0 && hasTimeFilter) {
          compileContextAux(overrides, nextShifted);
        }
        walkExprContexts(node.expr, overrides, nextShifted, visiting);
        return;
      }
      case "parent": {
        const pOv = resolveParentOverride(node.dim);
        const nextOverrides = mergeOverride(overrides, pOv);
        compileContextAux(nextOverrides, shiftedTime);
        walkExprContexts(node.expr, nextOverrides, shiftedTime, visiting);
        return;
      }
      case "tuple": {
        let nextOverrides = [...overrides];
        // Handle formula calculated member targets inside `tuple(...)` too
        const formulaRefsToCompile: Array<{ dim: string; refKeys: string[]; hasAll: boolean }> = [];
        for (const ov of node.overrides) {
          if (ov.all) {
            nextOverrides = mergeOverride(nextOverrides, { dim: ov.dim, kind: "all" });
          } else if (ov.member !== undefined) {
            const cm = calcMembers.get(ov.dim);
            if (cm?.exprs.has(ov.member)) {
              const collected = new Set<string>();
              let usesAll = false;
              const collectFm = (k: string, seen: Set<string>) => {
                if (seen.has(k)) return;
                seen.add(k);
                const ast = cm.exprs.get(k);
                if (!ast) {
                  collected.add(k);
                  return;
                }
                if (memberExprHasAll(ast)) usesAll = true;
                for (const r of memberExprRefs(ast)) collectFm(r, seen);
              };
              collectFm(ov.member, new Set());
              formulaRefsToCompile.push({ dim: ov.dim, refKeys: [...collected], hasAll: usesAll });
            } else {
              nextOverrides = mergeOverride(nextOverrides, {
                dim: ov.dim,
                kind: "member",
                ...(ov.level ? { level: ov.level } : {}),
                member: ov.member,
              });
            }
          }
        }
        if (formulaRefsToCompile.length === 0) {
          compileContextAux(nextOverrides, shiftedTime);
          walkExprContexts(node.expr, nextOverrides, shiftedTime, visiting);
        } else {
          for (const fr of formulaRefsToCompile) {
            if (fr.hasAll) {
              const ovAll = mergeOverride(nextOverrides, { dim: fr.dim, kind: "all" });
              compileContextAux(ovAll, shiftedTime);
              walkExprContexts(node.expr, ovAll, shiftedTime, visiting);
            }
            for (const rk of fr.refKeys) {
              const ovMem = mergeOverride(nextOverrides, { dim: fr.dim, kind: "member", member: rk });
              compileContextAux(ovMem, shiftedTime);
              walkExprContexts(node.expr, ovMem, shiftedTime, visiting);
            }
          }
        }
        return;
      }
    }
  };

  for (const mk of activeMeasures) {
    const ast = calc.get(mk);
    if (ast) walkExprContexts(ast, [], false, new Set([mk]));
  }
  for (const f of query.rowFilters ?? []) {
    if (f.measure && !f.measure.includes("~")) {
      const ast = calc.get(f.measure);
      if (ast) walkExprContexts(ast, [], false, new Set([f.measure]));
    }
  }
  if (query.top && !query.top.measure.includes("~")) {
    const ast = calc.get(query.top.measure);
    if (ast) walkExprContexts(ast, [], false, new Set([query.top.measure]));
  }
  if (query.sort && query.sort.by !== "label" && !query.sort.by.includes("~")) {
    const ast = calc.get(query.sort.by);
    if (ast) walkExprContexts(ast, [], false, new Set([query.sort.by]));
  }

  // ── 7. Phase 2: Calculated Dimension Members (Aggregate & Formula on rows/columns/pages) ─
  const calcMemberAxisItems: CompiledCalcMemberAxisItem[] = [];

  const ensureFormulaMemberRefs = (dimKey: string, level: string, cmKey: string): void => {
    const compiled = calcMembers.get(dimKey);
    if (!compiled) return;
    const seen = new Set<string>();
    const visit = (k: string): void => {
      if (seen.has(k)) return;
      seen.add(k);
      const expr = compiled.exprs.get(k);
      if (!expr) {
        // Regular or aggregate leaf member referenced by formula: ensure its context aux query exists
        compileContextAux([{ dim: dimKey, kind: "member", level, member: k }], false);
        return;
      }
      if (memberExprHasAll(expr)) {
        compileContextAux([{ dim: dimKey, kind: "all" }], false);
      }
      for (const ref of memberExprRefs(expr)) visit(ref);
    };
    visit(cmKey);
  };

  // Ensure page formula member references are fetched
  for (const pf of pageFormulas) {
    ensureFormulaMemberRefs(pf.dim, pf.level, pf.key);
  }

  // Register calculated members active on rows or columns
  const registerAxisCalcMembers = (axis: "rows" | "columns", dims: readonly CompiledAxisDim[]): void => {
    const allCmSpecs = query.calculatedMembers ?? [];
    if (allCmSpecs.length === 0) return;

    dims.forEach((d, dimIdx) => {
      if (d.isAllOnly) return;
      const compiled = calcMembers.get(d.dim);
      if (!compiled) return;

      const dimCmSpecs = allCmSpecs.filter(
        (cm) => cm.dim === d.dim && (!cm.hierarchy || cm.hierarchy === d.hierarchy),
      );
      if (dimCmSpecs.length === 0) return;

      const spec = query.dimensions[d.dim];
      const isV1 = query.compat === "v1";
      const explicitKeys =
        spec?.mode === "members" && spec.members && !spec.members.some((m) => m.t === "all")
          ? new Set(
              spec.members
                .filter((m): m is { t: "cm"; k: string } | { t: "m"; k: string } => m.t === "cm" || m.t === "m")
                .map((m) => m.k),
            )
          : null;

      // Include calculated member when:
      //  - v1 compat: always included unless explicitly filtered out in `members`
      //  - v2: included in `mode: "level"` OR when explicitly listed in `spec.members`
      for (const cm of dimCmSpecs) {
        const included = isV1
          ? !explicitKeys || explicitKeys.has(cm.key)
          : spec?.mode === "level" || Boolean(explicitKeys?.has(cm.key));
        if (!included) continue;

        if (compiled.aggregates.has(cm.key)) {
          // Compile exact ClickHouse aggregate query for this aggregate calculated member!
          const aggAuxId = compileContextAux(
            [{ dim: d.dim, kind: "member", level: d.level, member: cm.key }],
            false,
          );
          calcMemberAxisItems.push({
            axis,
            dimIdx,
            dim: d.dim,
            hierarchy: d.hierarchy,
            level: d.level,
            key: cm.key,
            label: query.memberLabels?.[d.dim]?.[cm.key] ?? cm.label,
            kind: "calc_agg",
            aggAuxId,
            ...(cm.decimals !== undefined ? { calcDecimals: cm.decimals } : {}),
            ...(cm.unit !== undefined ? { calcUnit: cm.unit } : {}),
          });
        } else if (compiled.exprs.has(cm.key)) {
          ensureFormulaMemberRefs(d.dim, d.level, cm.key);
          calcMemberAxisItems.push({
            axis,
            dimIdx,
            dim: d.dim,
            hierarchy: d.hierarchy,
            level: d.level,
            key: cm.key,
            label: query.memberLabels?.[d.dim]?.[cm.key] ?? cm.label,
            kind: "calc_formula",
            ...(cm.decimals !== undefined ? { calcDecimals: cm.decimals } : {}),
            ...(cm.unit !== undefined ? { calcUnit: cm.unit } : {}),
          });
        }
      }
    });
  };

  registerAxisCalcMembers("rows", rowsCompiled.dims);
  registerAxisCalcMembers("columns", colsCompiled.dims);

  // ── 7b. Exact `distinctCount` auxiliary rollups for expanded tree ancestor depths ─
  if (hasDistinctCount) {
    const distinctOnlyMeasures = baseMeasures.filter((m) => m.aggregate === "distinctCount");
    const addTreeDistinctAux = (axis: "rows" | "columns", dims: readonly CompiledAxisDim[]): void => {
      dims.forEach((d, dimIdx) => {
        if (!d.tree || d.tree.levels.length < 2) return;
        const byDepth: Record<number, string> = {};
        const minDepth = Math.min(d.tree.startDepth, d.tree.levels.length - 1);
        for (let depth = minDepth; depth < d.tree.levels.length; depth++) {
          const auxId = `tree:${axis}:${dimIdx}:d${depth}`;
          const replaceDim = (list: readonly CompiledAxisDim[]): CompiledAxisDim[] =>
            list.map((ad, i) => {
              if (i !== dimIdx) return ad;
              if (depth === 0) {
                return { ...ad, level: ALL_MEMBER_KEY, keyExpr: `'${ALL_MEMBER_KEY}'`, orderExpr: "0", isAllOnly: true, tree: undefined };
              }
              const tl = d.tree!.levels[depth - 1]!;
              return { ...ad, level: tl.level, keyExpr: tl.keyExpr, orderExpr: tl.orderExpr, alias: tl.alias, orderAlias: tl.orderAlias, tree: undefined };
            });
          const auxRowDims = axis === "rows" ? replaceDim(rowsCompiled.dims) : rowsCompiled.dims.map((x) => ({ ...x, tree: undefined }));
          const auxColDims = axis === "columns" ? replaceDim(colsCompiled.dims) : colsCompiled.dims.map((x) => ({ ...x, tree: undefined }));
          registerAux({
            id: auxId,
            kind: "context",
            rowDims: auxRowDims,
            colDims: auxColDims,
            whereClauses,
            baseMeasures: distinctOnlyMeasures,
            maxRows: budget.maxCells + 1,
          });
          byDepth[depth] = auxId;
        }
        (d.tree as { distinctAuxByDepth?: Record<number, string> }).distinctAuxByDepth = byDepth;
      });
    };
    addTreeDistinctAux("rows", rowsCompiled.dims);
    addTreeDistinctAux("columns", colsCompiled.dims);
  }

  // ── 8. `showEmpty` support (single row dimension, Spec 5.3.4) ─────────────
  const showEmpty = query.nonEmpty?.rows === false;
  const showEmptyDim =
    showEmpty &&
    rowsCompiled.dims.length === 1 &&
    colsCompiled.dims.length === 0 &&
    !rowsCompiled.dims[0]?.isAllOnly &&
    !rowsCompiled.dims[0]?.tree
      ? rowsCompiled.dims[0]
      : undefined;

  return {
    cubeId: cube.id,
    source,
    measuresAxis,
    activeMeasures,
    rowDims: rowsCompiled.dims,
    colDims: colsCompiled.dims,
    rowFields: rowsCompiled.fields,
    columnFields: colsCompiled.fields,
    ...(nonMeasureColField ? { columnField: nonMeasureColField } : {}),
    baseMeasures,
    unpivot,
    whereClauses,
    baseScopeClauses,
    params: params.all(),
    maxGridRows: budget.maxCells + 1,
    hasDistinctCount,
    ...(showEmptyDim ? { showEmptyDim } : {}),
    needsDistinctRollups,
    auxQueries: [...auxMap.values()],
    ...(shiftAuxId ? { shiftAuxId } : {}),
    calcMemberAxisItems,
    pageFormulas,
  };
}
