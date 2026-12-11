/**
 * Drill-through: returns the underlying source rows that contributed to a
 * specific cell (or row) of a cube query result (both v1 and v2).
 *
 * Applies the EXACT same filtering rules as `buildCubeIndex` + `executeQuery`:
 *   1. viewer team scope (`teams`, derived from `cubeScope` on the server),
 *   2. cube definition's `rowFilter`,
 *   3. query `timeFilter`, page filters (`dimensions[d].page.members`) and
 *      unscoped member filters (`dimensions[d].members` / v1 `filters`),
 *   4. cell coordinates (`rows` + `column` / multi-dim `columns`, including
 *      `(none)`, relative time `rel:*`, `ALL_MEMBER_KEY` and `cm_*`),
 *   5. booking date column and value presence of the clicked `measure`
 *      (including `distinctCount`, and `Measures` placed on Rows, Columns or Pages).
 *
 * Only mapped columns (`role !== "ignore"`) are projected – unmapped raw source
 * fields are never exposed.
 *
 * PURE module: no Next/fs dependency, testable directly in scripts.
 */

import {
  cubeFromDefinition,
  isEmpty,
  readDay,
  readNumber,
  readText,
  rowBelongsToCube,
  TEAM_KEY,
  type ColumnMapping,
  type CubeDefinition,
  type SourceRow,
} from "./definition";
import { calcRefs, type ExprNode } from "./expr";
import { memberExprHasAll, memberExprRefs, type CompiledCalculatedMembers } from "./member-expr";
import { OTHERS_ROW_KEY } from "./postprocess";
import { prepareCubeQuery, type AnyCubeQuery, type MemberRef } from "./query";
import {
  ALL_MEMBER_KEY,
  cubeMeasure,
  hierarchyOf,
  logicalDimension,
  MEASURES_DIM,
  NONE_MEMBER_KEY,
  resolveLegacyDim,
  TIME_DIM_KEY,
  WEEKDAY_MEMBERS,
  type CubeDef,
} from "./schema";
import {
  isTimeLevelKey,
  matchesTimeFilter,
  RELATIVE_TIME_IDS,
  resolveRelativeTime,
  resolveTimeFilter,
  TIME_LEVEL_KEYS,
  timeMemberAt,
  timeMemberRange,
  todayBerlin,
  type RelativeTimeId,
  type TimeLevelKey,
} from "./time";

export const DRILL_THROUGH_DEFAULT_LIMIT = 100;
export const DRILL_THROUGH_MAX_LIMIT = 200;

export interface DrillThroughCoord {
  dim: string;
  member: string;
  /** Optional explicit level key when `dim` is a multi-level logical dimension. */
  level?: string;
}

export interface DrillThroughCell {
  /** Member coordinates along the row dimensions (1..4). */
  rows?: DrillThroughCoord[];
  /** Member coordinate along a single column dimension (v1 compatibility). */
  column?: DrillThroughCoord;
  /** Member coordinates along multiple column dimensions (v2, 1..4). */
  columns?: DrillThroughCoord[];
  /** Clicked measure key (selects its booking date column and checks value presence). */
  measure?: string;
}

export interface DrillThroughOptions {
  /** Reference ISO calendar day `"YYYY-MM-DD"` for relative time presets & `timeFilter` (default: today in Europe/Berlin). */
  today?: string;
}

export interface DrillThroughColumn {
  key: string;
  label: string;
}

export interface DrillThroughResult {
  columns: DrillThroughColumn[];
  rows: Record<string, string | number | null>[];
  totalRows: number;
  truncated: boolean;
}

const REL_ID_SET: ReadonlySet<string> = new Set(RELATIVE_TIME_IDS);
const WEEKDAY_SET: ReadonlySet<string> = new Set(WEEKDAY_MEMBERS);

function isRelativeTimeId(id: string): id is RelativeTimeId {
  return REL_ID_SET.has(id);
}

function inferTimeLevel(
  member: string,
  preferredHierarchy: string | undefined,
  explicitLevel?: string,
): TimeLevelKey | null {
  if (explicitLevel && isTimeLevelKey(explicitLevel)) return explicitLevel;
  if (/^\d{4}$/.test(member)) return preferredHierarchy === "weekly" ? "IsoJahr" : "Jahr";
  if (/^Q[1-4] \d{4}$/.test(member)) return "Quartal";
  if (/^\d{4}-W\d{2}$/.test(member)) return "IsoWoche";
  if (/^KW \d{1,2}(?: \d{4})?$/.test(member)) return "Zeit";
  if (/^\d{2}\.\d{2}\.\d{4}$/.test(member)) return "Tag";
  if (WEEKDAY_SET.has(member)) return "Wochentag";
  if (timeMemberRange("Monat", member) !== null) return "Monat";
  for (const lvl of TIME_LEVEL_KEYS) {
    if (timeMemberRange(lvl, member) !== null) return lvl;
  }
  return null;
}

function expandMemberConstraint(
  memberKey: string,
  compiled: CompiledCalculatedMembers | undefined,
  visited = new Set<string>(),
): { any: boolean; set: Set<string> } {
  const set = new Set<string>();
  if (!compiled) {
    set.add(memberKey);
    return { any: false, set };
  }
  if (visited.has(memberKey)) return { any: false, set };
  visited.add(memberKey);

  const agg = compiled.aggregates.get(memberKey);
  if (agg) {
    for (const m of agg) set.add(m);
    return { any: false, set };
  }
  const expr = compiled.exprs.get(memberKey);
  if (expr) {
    // Formula calculated member: show rows contributing to any referenced member (or all if [ALL] is used)
    if (memberExprHasAll(expr)) return { any: true, set };
    for (const ref of memberExprRefs(expr)) {
      const sub = expandMemberConstraint(ref, compiled, visited);
      if (sub.any) return { any: true, set };
      for (const m of sub.set) set.add(m);
    }
    return { any: false, set };
  }
  set.add(memberKey);
  return { any: false, set };
}

function neededBaseMeasuresFor(measureKey: string, calc: Map<string, ExprNode>): Set<string> {
  const out = new Set<string>();
  const visited = new Set<string>();
  const walk = (k: string): void => {
    if (visited.has(k)) return;
    visited.add(k);
    const node = calc.get(k);
    if (!node) {
      out.add(k);
      return;
    }
    for (const ref of calcRefs(node)) walk(ref);
  };
  walk(measureKey);
  return out;
}

function rowHasBaseMeasure(row: SourceRow, mc: ColumnMapping): boolean {
  if (mc.aggregate === "distinctCount") {
    return readText(row[mc.column], mc.textPart) !== null;
  }
  return readNumber(row[mc.column], mc.scale) !== null;
}

type NonTimeConstraint = {
  levelKeys: string[];
  allowed: Set<string>;
  allowNone: boolean;
};

type TimePredicate = (day: string) => boolean;

/**
 * Extracts the source rows matching a cell of a v1 or v2 cube query.
 * Returns `{ ok: true, result }` or `{ ok: false, error }` (German message).
 */
export function drillThroughRows(
  def: CubeDefinition,
  sourceRows: SourceRow[],
  query: AnyCubeQuery,
  cell: DrillThroughCell,
  teams?: readonly string[],
  limit = DRILL_THROUGH_DEFAULT_LIMIT,
  cubeDef?: CubeDef,
  opts?: DrillThroughOptions,
): { ok: true; result: DrillThroughResult } | { ok: false; error: string } {
  const cube = cubeDef ?? cubeFromDefinition(def);
  const prep = prepareCubeQuery(cube, query);
  if (!prep.ok) return { ok: false, error: prep.error };
  const { cube: extended, query: v2Query, calc, calcMembers } = prep.prepared;
  const isV1 = v2Query.compat === "v1";
  const today = opts?.today ?? todayBerlin();

  const allCoords: DrillThroughCoord[] = [
    ...(cell.rows ?? []),
    ...(cell.columns ?? []),
    ...(cell.column ? [cell.column] : []),
  ];

  if (allCoords.some((c) => c.member === OTHERS_ROW_KEY)) {
    return { ok: false, error: "Für die Sammelzeile „All others“ ist kein Drill-through verfügbar." };
  }

  // Resolve target measure (from `cell.measure`, a `Measures` coordinate on rows/columns, or `Measures` page)
  let rawMeasureInput = cell.measure?.trim() || undefined;
  if (!rawMeasureInput) {
    const mCoord = allCoords.find((c) => c.dim === MEASURES_DIM);
    if (mCoord?.member) rawMeasureInput = mCoord.member;
  }
  if (!rawMeasureInput && v2Query.pages?.includes(MEASURES_DIM)) {
    const mRefs = v2Query.dimensions[MEASURES_DIM]?.page?.members ?? [];
    const firstRef = mRefs.find((r): r is Extract<MemberRef, { t: "m" }> => r.t === "m");
    rawMeasureInput = firstRef?.k ?? v2Query.measures[0];
  }
  const rawMeasure = rawMeasureInput?.includes("~") ? rawMeasureInput.split("~")[0] : rawMeasureInput;
  if (rawMeasure && !cubeMeasure(extended, rawMeasure)) {
    return { ok: false, error: `Unbekannte Kennzahl „${rawMeasure}“ für Drill-through.` };
  }

  const cap = Math.min(DRILL_THROUGH_MAX_LIMIT, Math.max(1, Math.trunc(limit)));
  const teamDim = def.columns.find((c) => c.role === "team");
  const teamColumn = teamDim?.column;
  const dimByKey = new Map<string, ColumnMapping>();
  for (const c of def.columns) {
    if (c.role === "dimension" && c.key) dimByKey.set(c.key, c);
  }
  const dateCols = def.columns.filter((c) => c.role === "date");
  const measureCols = def.columns.filter((c) => c.role === "measure" && c.key);

  const nonTimeConstraints: NonTimeConstraint[] = [];
  const timePredicates: TimePredicate[] = [];

  const isTimeDimOrLevel = (dimKey: string): boolean => dimKey === TIME_DIM_KEY || isTimeLevelKey(dimKey);

  const resolveLevelKeys = (dimOrLevel: string, explicitLevel?: string): string[] => {
    if (explicitLevel && (explicitLevel === TEAM_KEY || dimByKey.has(explicitLevel))) return [explicitLevel];
    if (dimOrLevel === TEAM_KEY || dimByKey.has(dimOrLevel)) return [dimOrLevel];
    const ld = logicalDimension(extended, dimOrLevel) ?? resolveLegacyDim(extended, dimOrLevel)?.dim;
    if (!ld) return [dimOrLevel];
    const spec = v2Query.dimensions[ld.key];
    if (spec?.level && (spec.level === TEAM_KEY || dimByKey.has(spec.level))) return [spec.level];
    const hier = hierarchyOf(ld, spec?.hierarchy) ?? ld.hierarchies[0];
    if (!hier) return [ld.key];
    const keys = hier.levels.map((l) => l.key).filter((k) => k === TEAM_KEY || dimByKey.has(k));
    return keys.length > 0 ? keys : [ld.key];
  };

  const compiledFor = (dimOrLevel: string): CompiledCalculatedMembers | undefined => {
    const ld = logicalDimension(extended, dimOrLevel) ?? resolveLegacyDim(extended, dimOrLevel)?.dim;
    return calcMembers.get(dimOrLevel) ?? (ld ? calcMembers.get(ld.key) : undefined);
  };

  const buildTimeRefMatcher = (
    ref: MemberRef,
    preferredHierarchy: string | undefined,
    fallbackLevel: string | undefined,
    compiled: CompiledCalculatedMembers | undefined,
  ): TimePredicate | "any" => {
    if (ref.t === "all") return "any";
    if (ref.t === "rel") {
      const range = resolveRelativeTime(ref.id, today);
      return (day) => day >= range.from && day <= range.to;
    }
    if (ref.t === "cm") {
      const exp = expandMemberConstraint(ref.k, compiled);
      if (exp.any) return "any";
      const matchers: TimePredicate[] = [];
      for (const leaf of exp.set) {
        const lvl = inferTimeLevel(leaf, preferredHierarchy, fallbackLevel);
        if (lvl) matchers.push((day) => timeMemberAt(day, lvl) === leaf);
      }
      return (day) => matchers.some((fn) => fn(day));
    }
    if (ref.k === ALL_MEMBER_KEY) return "any";
    if (ref.k.startsWith("rel:")) {
      const id = ref.k.slice(4);
      if (isRelativeTimeId(id)) {
        const range = resolveRelativeTime(id, today);
        return (day) => day >= range.from && day <= range.to;
      }
      return () => false;
    }
    if (compiled && (compiled.aggregates.has(ref.k) || compiled.exprs.has(ref.k))) {
      const exp = expandMemberConstraint(ref.k, compiled);
      if (exp.any) return "any";
      const matchers: TimePredicate[] = [];
      for (const leaf of exp.set) {
        const lvl = inferTimeLevel(leaf, preferredHierarchy, ref.l ?? fallbackLevel);
        if (lvl) matchers.push((day) => timeMemberAt(day, lvl) === leaf);
      }
      return (day) => matchers.some((fn) => fn(day));
    }
    const lvl = inferTimeLevel(ref.k, preferredHierarchy, ref.l ?? fallbackLevel);
    if (!lvl) return () => false;
    return (day) => timeMemberAt(day, lvl) === ref.k;
  };

  const addRefsConstraint = (
    dimKey: string,
    refs: readonly MemberRef[],
    preferredHierarchy?: string,
    fallbackLevel?: string,
  ): void => {
    if (refs.length === 0 || refs.some((r) => r.t === "all")) return;
    const compiled = compiledFor(dimKey);

    if (isTimeDimOrLevel(dimKey)) {
      const explicitLvl = isTimeLevelKey(dimKey) ? dimKey : fallbackLevel;
      const preds: TimePredicate[] = [];
      for (const ref of refs) {
        const pred = buildTimeRefMatcher(ref, preferredHierarchy, explicitLvl, compiled);
        if (pred === "any") return;
        preds.push(pred);
      }
      if (preds.length > 0) {
        timePredicates.push((day) => preds.some((fn) => fn(day)));
      }
      return;
    }

    const allowed = new Set<string>();
    let allowNone = false;
    const levelKeySet = new Set<string>();
    for (const ref of refs) {
      if (ref.t === "cm") {
        const exp = expandMemberConstraint(ref.k, compiled);
        if (exp.any) return;
        for (const leaf of exp.set) {
          if (leaf === NONE_MEMBER_KEY) {
            if (!isV1) allowNone = true;
          } else {
            allowed.add(leaf);
          }
        }
        for (const lk of resolveLevelKeys(dimKey, fallbackLevel)) levelKeySet.add(lk);
      } else if (ref.t === "m") {
        if (ref.k === ALL_MEMBER_KEY) return;
        if (ref.k === NONE_MEMBER_KEY) {
          if (!isV1) allowNone = true;
        } else {
          const exp = expandMemberConstraint(ref.k, compiled);
          if (exp.any) return;
          for (const leaf of exp.set) {
            if (leaf === NONE_MEMBER_KEY) {
              if (!isV1) allowNone = true;
            } else {
              allowed.add(leaf);
            }
          }
        }
        for (const lk of resolveLevelKeys(dimKey, ref.l ?? fallbackLevel)) levelKeySet.add(lk);
      }
    }
    const levelKeys = levelKeySet.size > 0 ? [...levelKeySet] : resolveLevelKeys(dimKey, fallbackLevel);
    nonTimeConstraints.push({ levelKeys, allowed, allowNone });
  };

  // Track which logical dimensions have a concrete (non-ALL) cell coordinate
  const cellLogicalDims = new Set<string>();
  for (const coord of allCoords) {
    if (coord.dim === MEASURES_DIM || coord.member === ALL_MEMBER_KEY) continue;
    if (isTimeDimOrLevel(coord.dim)) {
      cellLogicalDims.add(TIME_DIM_KEY);
    } else {
      const ld = logicalDimension(extended, coord.dim) ?? resolveLegacyDim(extended, coord.dim)?.dim;
      cellLogicalDims.add(ld ? ld.key : coord.dim);
    }
  }

  // 1. Apply query `timeFilter` and `page` filters (plus `mode === "members"` when unscoped by cell)
  for (const [dimKey, spec] of Object.entries(v2Query.dimensions)) {
    if (dimKey === MEASURES_DIM) continue;
    if (spec.timeFilter) {
      const resolved = resolveTimeFilter(spec.timeFilter, today);
      timePredicates.push((day) => (!resolved.from || day >= resolved.from) && (!resolved.to || day <= resolved.to));
    }
    if (spec.page?.members.length) {
      addRefsConstraint(dimKey, spec.page.members, spec.hierarchy, spec.level);
    }
    if (spec.mode === "members" && spec.members?.length) {
      const applyAxisMembers = isV1 || !cellLogicalDims.has(dimKey);
      if (applyAxisMembers) {
        addRefsConstraint(dimKey, spec.members, spec.hierarchy, spec.level);
      }
    }
  }

  // 2. Apply concrete cell coordinates (rows + columns)
  for (const coord of allCoords) {
    if (coord.dim === MEASURES_DIM || coord.member === ALL_MEMBER_KEY) continue;
    const ld = isTimeDimOrLevel(coord.dim)
      ? logicalDimension(extended, TIME_DIM_KEY)
      : (logicalDimension(extended, coord.dim) ?? resolveLegacyDim(extended, coord.dim)?.dim);
    const spec = ld ? v2Query.dimensions[ld.key] : undefined;
    const ref: MemberRef = coord.member.startsWith("rel:")
      ? (() => {
          const id = coord.member.slice(4);
          return isRelativeTimeId(id) ? { t: "rel", id } : { t: "m", k: coord.member, ...(coord.level ? { l: coord.level } : {}) };
        })()
      : { t: "m", k: coord.member, ...(coord.level ? { l: coord.level } : {}) };
    addRefsConstraint(coord.dim, [ref], spec?.hierarchy, coord.level ?? spec?.level);
  }

  // Determine which base measures / date columns apply to the clicked cell
  const baseMeasures = rawMeasure ? neededBaseMeasuresFor(rawMeasure, calc) : null;
  const relevantDates: ColumnMapping[] = (() => {
    if (!dateCols.length) return [];
    if (!baseMeasures) return dateCols;
    const cols = new Set<string>();
    for (const mk of baseMeasures) {
      const dc = dateCols.find((d) => d.key === mk);
      if (dc) cols.add(dc.column);
      const mc = measureCols.find((m) => m.key === mk);
      if (mc?.bookedBy) cols.add(mc.bookedBy);
    }
    return cols.size ? dateCols.filter((d) => cols.has(d.column)) : dateCols;
  })();

  // Columns to project: mapped non-ignored source columns in definition order (deduplicated by column name)
  const projected: { col: string; label: string; kind: ColumnMapping["role"] }[] = [];
  const seenCols = new Set<string>();
  for (const c of def.columns) {
    if (c.role === "ignore" || seenCols.has(c.column)) continue;
    seenCols.add(c.column);
    const label = c.role === "team" ? "Team" : c.label ?? c.column;
    projected.push({ col: c.column, label, kind: c.role });
  }

  const matched: Record<string, string | number | null>[] = [];
  let totalRows = 0;

  rowLoop: for (const row of sourceRows) {
    if (!rowBelongsToCube(def, row, teams)) continue;

    // Check non-time dimension constraints
    for (const c of nonTimeConstraints) {
      let levelPassed = false;
      for (const lk of c.levelKeys) {
        let val: string | null = null;
        if (lk === TEAM_KEY && teamColumn) {
          val = isEmpty(row[teamColumn]) ? null : String(row[teamColumn]).trim();
        } else {
          const colDef = dimByKey.get(lk);
          if (colDef) val = readText(row[colDef.column], colDef.textPart);
        }
        if (val === null ? c.allowNone : c.allowed.has(val)) {
          levelPassed = true;
          break;
        }
      }
      if (!levelPassed) continue rowLoop;
    }

    // Check measure / date constraints
    if (dateCols.length === 0) {
      if (baseMeasures) {
        const hasAny = [...baseMeasures].some((mk) => {
          if (def.rowCount?.key === mk) return true;
          const mc = measureCols.find((m) => m.key === mk);
          return mc ? rowHasBaseMeasure(row, mc) : false;
        });
        if (!hasAny) continue;
      }
    } else {
      let dateOk = false;
      for (const dc of relevantDates) {
        const day = readDay(row[dc.column], dc.dateFormat);
        if (!day) continue;
        if (!timePredicates.every((fn) => fn(day))) continue;
        if (!baseMeasures) {
          dateOk = true;
          break;
        }
        const hasMeasure = [...baseMeasures].some((mk) => {
          if (dc.key === mk) return true;
          const mc = measureCols.find((m) => m.key === mk && m.bookedBy === dc.column);
          return mc ? rowHasBaseMeasure(row, mc) : false;
        });
        if (hasMeasure) {
          dateOk = true;
          break;
        }
      }
      if (!dateOk) continue;
    }

    totalRows++;
    if (matched.length < cap) {
      const out: Record<string, string | number | null> = {};
      for (const p of projected) {
        const raw = row[p.col];
        if (isEmpty(raw)) {
          out[p.col] = null;
        } else if (typeof raw === "number" && Number.isFinite(raw)) {
          out[p.col] = raw;
        } else {
          const text = String(raw).trim();
          out[p.col] = p.kind === "team" && teamDim?.memberLabels?.[text] ? teamDim.memberLabels[text] : text;
        }
      }
      matched.push(out);
    }
  }

  return {
    ok: true,
    result: {
      columns: projected.map((p) => ({ key: p.col, label: p.label })),
      rows: matched,
      totalRows,
      truncated: totalRows > matched.length,
    },
  };
}
