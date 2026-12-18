/**
 * Pure `CubeQueryV2` + `CubeDefinition` -> `ClickHousePlan` compiler
 * (Spec v2.0, Phase 1).
 *
 * Security & parity invariants:
 *   - Every identifier (database, table, column) is checked against `CLICKHOUSE_IDENTIFIER_RE`
 *     and backtick-quoted; invalid identifiers throw before any SQL is emitted.
 *   - Every user/filter/scope value is bound as a `{pN:Type}` parameter (never interpolated).
 *   - Non-null `input.teams` ALWAYS emits a `team IN {pN:Array(String)}` predicate (or `1 = 0`
 *     when empty) so cross-team leakage is impossible by construction.
 *   - Multi-date cubes unpivot in a single pass via `ARRAY JOIN` matching `extractCubeData`.
 *   - Time levels match `timeMemberAt` (`time.ts`) & `dataset.ts` character-for-character.
 *   - Empty-set aggregates return `NULL` (never `0`); empty strings normalize to `NULL` before
 *     `uniqExact` and to `__NONE__` for dimensions.
 *
 * PURE module: no `fs`, no `next/*`, importable from client, server and scripts.
 */

import type { CubeResultField } from "../../axes";
import { TEAM_KEY, type ColumnMapping, type CubeDefinition, type DateFormat, type Scale, type TextPart } from "../../definition";
import { calcRefs, type ExprNode } from "../../expr";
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
import { isTimeLevelKey, resolveRelativeTime, resolveTimeFilter, timeMemberRange, type TimeLevelKey } from "../../time";
import { CLICKHOUSE_IDENTIFIER_RE, type StoredClickHouseSource } from "../source-schema";
import { CubeQueryError, type ExecutorInput } from "../types";
import type {
  BoundParam,
  ClickHousePlan,
  CompiledAxisDim,
  CompiledBaseMeasure,
  EventUnpivotSpec,
  ParamType,
} from "./plan";

/** Safe ClickHouse column identifier (allows CSV headers with spaces/umlauts; rejects backticks, backslashes, semicolons, control chars). */
const SAFE_CH_COLUMN_RE = /^[^\x00-\x1f`\\;]{1,120}$/;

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

/** Checks if a calculated-measure AST uses out-of-grid context functions unsupported in Phase 1. */
function exprUsesOutOfGrid(node: ExprNode): boolean {
  switch (node.type) {
    case "num":
    case "ref":
      return false;
    case "neg":
    case "not":
    case "isEmpty":
      return exprUsesOutOfGrid(node.arg);
    case "bin":
    case "cmp":
    case "logic":
      return exprUsesOutOfGrid(node.left) || exprUsesOutOfGrid(node.right);
    case "call":
      return node.args.some(exprUsesOutOfGrid);
    case "if":
      return (
        exprUsesOutOfGrid(node.cond) ||
        exprUsesOutOfGrid(node.thenExpr) ||
        exprUsesOutOfGrid(node.elseExpr)
      );
    case "tuple":
    case "shift":
    case "parent":
    case "cumulative":
    case "movingAvg":
      return true;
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
      if (exprUsesOutOfGrid(ast)) {
        throw new CubeQueryError(
          "E_NOT_SUPPORTED",
          `Die berechnete Kennzahl „${mk}“ verwendet kontextübergreifende Funktionen (tuple/shift/parent/cumulative/movingAvg), die für ClickHouse-Quellen in Phase 1 noch nicht unterstützt werden.`,
        );
      }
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

/** Compiles a `CubeQueryV2` against a ClickHouse `CubeDefinition` into a pure `ClickHousePlan`. */
export function compileClickHousePlan(
  def: CubeDefinition,
  source: Pick<StoredClickHouseSource, "id" | "database" | "table" | "mode"> & {
    typedColumns?: TypedColumnsMap;
  },
  input: ExecutorInput,
): ClickHousePlan {
  const { cube, query, calc, teams, today, budget } = input;
  const typedColumns = source.typedColumns;
  const params = new ParamBuilder();

  // Validate source identifiers eagerly (Spec 5.9.1)
  if (source.database) quoteIdent(source.database);
  quoteIdent(source.table);

  // Check for unsupported Phase 1 query features (fail loudly with E_NOT_SUPPORTED)
  if (query.calculatedMembers && Object.keys(query.calculatedMembers).length > 0) {
    throw new CubeQueryError(
      "E_NOT_SUPPORTED",
      "Berechnete Dimensionsmitglieder werden auf ClickHouse-Quellen aktuell noch nicht unterstützt.",
    );
  }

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

      const isAllOnly =
        !isV1 &&
        !entry.fixedLevel &&
        !hasDrilled &&
        ((effMode === "all" && !allExpanded) || (isMembersAllOnly && !allExpanded));

      const includeAllParent =
        !isV1 &&
        !entry.fixedLevel &&
        !hasDrilled &&
        ((effMode === "all" && allExpanded && !allHidden) || (isMembersAllOnly && allExpanded && !allHidden));

      const allMemberLabel =
        query.memberLabels?.[entry.dim]?.[ALL_MEMBER_KEY] ??
        hier?.allMemberLabel ??
        `All ${ld?.label ?? dimDef?.label ?? entry.dim}`;

      let keyExpr: string;
      let orderExpr: string;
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
      }

      const fieldLabel = fld?.label ?? dimDef?.label ?? resolved.level;
      const field: CubeResultField =
        !isV1 && (isAllOnly || includeAllParent) && ld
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
        level: isAllOnly ? ALL_MEMBER_KEY : resolved.level,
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
      });
      idx++;
    }

    return { dims, fields };
  };

  const rowsCompiled = compileAxisList(query.rows, "r");
  const colsCompiled = compileAxisList(query.columns, "c");

  const nonMeasureColField = colsCompiled.fields.find((f) => f.key !== MEASURES_DIM);

  // ── 4. WHERE predicates (rowFilter + cubeScope + dimension filters + timeFilter) ─
  const whereClauses: string[] = [];
  const baseScopeClauses: string[] = [];

  // 4a. Cube definition `rowFilter`
  if (def.rowFilter) {
    const qCol = quoteColumn(def.rowFilter.column);
    const trimmed = `trimBoth(toString(${qCol}))`;
    if (def.rowFilter.op === "empty") {
      const c = `(isNull(${qCol}) OR ${trimmed} = '')`;
      whereClauses.push(c);
      baseScopeClauses.push(c);
    } else if (def.rowFilter.op === "notEmpty") {
      const c = `(isNotNull(${qCol}) AND ${trimmed} != '')`;
      whereClauses.push(c);
      baseScopeClauses.push(c);
    } else if (def.rowFilter.op === "equals") {
      const pVal = params.add("String", def.rowFilter.value ?? "");
      const c = `(isNotNull(${qCol}) AND ${trimmed} = ${pVal})`;
      whereClauses.push(c);
      baseScopeClauses.push(c);
    }
  }

  // 4b. Mandatory `cubeScope` team filter (Spec 5.3.5 — NEVER bypassed)
  if (teams !== null) {
    const teamCol = def.columns.find((c) => c.role === "team");
    if (teamCol) {
      if (teams.length === 0) {
        whereClauses.push("1 = 0");
        baseScopeClauses.push("1 = 0");
      } else {
        const expr = dimKeyExpr(teamCol, params);
        const pTeams = params.add("Array(String)", [...teams]);
        const c = `${expr} IN ${pTeams}`;
        whereClauses.push(c);
        baseScopeClauses.push(c);
      }
    }
  }

  // 4c. Dimension member filters & timeFilter across `query.dimensions`
  for (const [dimKey, spec] of Object.entries(query.dimensions)) {
    if (dimKey === MEASURES_DIM) continue;
    const isTime = dimKey === TIME_DIM_KEY || isTimeLevelKey(dimKey);

    if (spec.timeFilter) {
      if (!hasDates) {
        throw new CubeQueryError("E_UNKNOWN_DIMENSION", "Zeitfilter erfordert eine Datumsspalte im Cube.");
      }
      const bounds = resolveTimeFilter(spec.timeFilter, today);
      if (bounds.from) {
        const pFrom = params.add("String", bounds.from);
        whereClauses.push(`_ev.1 >= toDate32(${pFrom})`);
      }
      if (bounds.to) {
        const pTo = params.add("String", bounds.to);
        whereClauses.push(`_ev.1 <= toDate32(${pTo})`);
      }
    }

    const memberFilterLists: (typeof spec.members)[] = [];
    if (spec.mode === "members" && spec.members && spec.members.length > 0) {
      memberFilterLists.push(spec.members);
    }
    if (spec.page?.members && spec.page.members.length > 0) {
      memberFilterLists.push(spec.page.members);
    }

    for (const refs of memberFilterLists) {
      if (!refs || refs.length === 0) continue;
      const hasAll = refs.some((m) => m.t === "all");
      if (hasAll) continue;

      const orParts: string[] = [];
      const resolved = resolveDimLevel(cube, dimKey, undefined, query);

      const exactByLevel = new Map<string, string[]>();
      for (const ref of refs) {
        if (ref.t === "rel") {
          if (!hasDates) continue;
          const rg = resolveRelativeTime(ref.id, today);
          const pFrom = params.add("String", rg.from);
          const pTo = params.add("String", rg.to);
          orParts.push(`(_ev.1 >= toDate32(${pFrom}) AND _ev.1 <= toDate32(${pTo}))`);
        } else if (ref.t === "m") {
          const targetLevel = ref.l ?? resolved.level;
          if (isTime && hasDates) {
            const rg = timeMemberRange(targetLevel, ref.k);
            if (rg) {
              const pFrom = params.add("String", rg.from);
              const pTo = params.add("String", rg.to);
              orParts.push(`(_ev.1 >= toDate32(${pFrom}) AND _ev.1 <= toDate32(${pTo}))`);
              continue;
            }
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

      if (orParts.length > 0) {
        whereClauses.push(orParts.length === 1 ? orParts[0]! : `(${orParts.join(" OR ")})`);
      } else {
        whereClauses.push("1 = 0");
      }
    }
  }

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

  // ── 6. `showEmpty` support (single row dimension, Spec 5.3.4) ─────────────
  const showEmpty = query.nonEmpty?.rows === false;
  const showEmptyDim =
    showEmpty &&
    rowsCompiled.dims.length === 1 &&
    colsCompiled.dims.length === 0 &&
    !rowsCompiled.dims[0]?.isAllOnly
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
  };
}
