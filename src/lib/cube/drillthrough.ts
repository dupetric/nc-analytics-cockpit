/**
 * Drill-through: returns the underlying source rows that contributed to a
 * specific cell (or row) of a cube query result.
 *
 * Applies the EXACT same filtering rules as `factsFromRows` + `executeQuery`:
 *   1. viewer team scope (`teams`, derived from `cubeScope` on the server),
 *   2. cube definition's `rowFilter`,
 *   3. query `filters` (page filters + axis member filters),
 *   4. cell coordinates (`rows` + optional `column`),
 *   5. booking date column of the clicked `measure` (for time-series cubes).
 *
 * Only mapped columns (`role !== "ignore"`) are projected – unmapped raw source
 * fields are never exposed.
 *
 * PURE module: no Next/fs dependency, testable directly in scripts.
 */

import { dayLabel, monthOf, weekdayOf, weekOf } from "./dataset";
import {
  cubeFromDefinition,
  isEmpty,
  readDay,
  readNumber,
  readText,
  TEAM_KEY,
  TIME_PARTS,
  type ColumnMapping,
  type CubeDefinition,
  type SourceRow,
  type TimePart,
} from "./definition";
import { calcRefs, type ExprNode } from "./expr";
import { memberExprRefs, type CompiledCalculatedMembers } from "./member-expr";
import { prepareCubeQuery, type CubeQuery } from "./query";
import { cubeMeasure, type CubeDef } from "./schema";

export const DRILL_THROUGH_DEFAULT_LIMIT = 100;
export const DRILL_THROUGH_MAX_LIMIT = 200;

export interface DrillThroughCell {
  /** Member coordinates along the row dimensions, e.g. `[{ dim: "Queue", member: "Rootserver" }]`. */
  rows?: { dim: string; member: string }[];
  /** Member coordinate along the column dimension (cross table). */
  column?: { dim: string; member: string };
  /** Clicked measure key (selects its booking date column and checks non-null numeric value). */
  measure?: string;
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
    const hasAll = (n: typeof expr): boolean => {
      if (n.type === "all") return true;
      if (n.type === "neg") return hasAll(n.arg);
      if (n.type === "bin") return hasAll(n.left) || hasAll(n.right);
      if (n.type === "call") return n.args.some(hasAll);
      return false;
    };
    if (hasAll(expr)) return { any: true, set };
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

function passesCubeRowFilter(def: CubeDefinition, row: SourceRow): boolean {
  const f = def.rowFilter;
  if (!f) return true;
  const v = row[f.column];
  if (f.op === "empty") return isEmpty(v);
  if (f.op === "notEmpty") return !isEmpty(v);
  return String(v ?? "").trim() === (f.value ?? "");
}

function timeDimValue(day: string, part: TimePart): string {
  switch (part) {
    case "Jahr":
      return day.slice(0, 4);
    case "Monat":
      return monthOf(day);
    case "Zeit":
      return weekOf(day);
    case "Tag":
      return dayLabel(day);
    case "Wochentag":
      return weekdayOf(day);
  }
}

function neededBaseMeasuresFor(measureKey: string, calc: Map<string, ExprNode>): Set<string> {
  const out = new Set<string>();
  const walk = (k: string): void => {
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

/**
 * Extracts the source rows matching a cell of a cube query.
 * Returns `{ ok: true, result }` or `{ ok: false, error }` (German message).
 */
export function drillThroughRows(
  def: CubeDefinition,
  sourceRows: SourceRow[],
  query: CubeQuery,
  cell: DrillThroughCell,
  teams?: readonly string[],
  limit = DRILL_THROUGH_DEFAULT_LIMIT,
  cubeDef?: CubeDef,
): { ok: true; result: DrillThroughResult } | { ok: false; error: string } {
  const cube = cubeDef ?? cubeFromDefinition(def);
  const prep = prepareCubeQuery(cube, query);
  if (!prep.ok) return { ok: false, error: prep.error };
  const { cube: extended, calc, calcMembers } = prep.prepared;

  // Resolve target measure (strip calc column suffix like `eingang~pctOfTotal` → `eingang`)
  const rawMeasure = cell.measure?.includes("~") ? cell.measure.split("~")[0] : cell.measure;
  if (rawMeasure && !cubeMeasure(extended, rawMeasure)) {
    return { ok: false, error: `Unbekannte Kennzahl „${rawMeasure}“ für Drill-through.` };
  }

  const cap = Math.min(DRILL_THROUGH_MAX_LIMIT, Math.max(1, Math.trunc(limit)));
  const teamColumn = def.columns.find((c) => c.role === "team")?.column;
  const dimCols = def.columns.filter((c) => c.role === "dimension" && c.key);
  const dimByKey = new Map<string, ColumnMapping>(dimCols.map((c) => [c.key!, c]));
  const dateCols = def.columns.filter((c) => c.role === "date");
  const measureCols = def.columns.filter((c) => c.role === "measure" && c.key);
  const parts = def.timeParts ?? TIME_PARTS;
  const timePartSet = new Set<string>(parts);

  // Build dimension constraints: each entry is a dim key plus an allowed member set (all entries must pass)
  type Constraint = { dim: string; allowed: Set<string> };
  const constraints: Constraint[] = [];
  const addConstraint = (dim: string, members: string[]): void => {
    const compiled = calcMembers.get(dim);
    const union = new Set<string>();
    for (const m of members) {
      const exp = expandMemberConstraint(m, compiled);
      if (exp.any) return; // [ALL] matches any regular value of this dimension
      for (const leaf of exp.set) union.add(leaf);
    }
    constraints.push({ dim, allowed: union });
  };

  for (const f of query.filters) addConstraint(f.dim, f.members);
  for (const r of cell.rows ?? []) addConstraint(r.dim, [r.member]);
  if (cell.column) addConstraint(cell.column.dim, [cell.column.member]);

  const nonTimeConstraints = constraints.filter((c) => !timePartSet.has(c.dim));
  const timeConstraints = constraints.filter((c) => timePartSet.has(c.dim));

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
  const teamDim = def.columns.find((c) => c.role === "team");
  for (const c of def.columns) {
    if (c.role === "ignore" || seenCols.has(c.column)) continue;
    seenCols.add(c.column);
    const label = c.role === "team" ? "Team" : c.label ?? c.column;
    projected.push({ col: c.column, label, kind: c.role });
  }

  const matched: Record<string, string | number | null>[] = [];
  let totalRows = 0;

  rowLoop: for (const row of sourceRows) {
    if (teamColumn && teams && !teams.includes(String(row[teamColumn] ?? ""))) continue;
    if (!passesCubeRowFilter(def, row)) continue;

    // Check non-time dimension constraints
    for (const c of nonTimeConstraints) {
      let val: string | null = null;
      if (c.dim === TEAM_KEY && teamColumn) {
        val = isEmpty(row[teamColumn]) ? null : String(row[teamColumn]).trim();
      } else {
        const colDef = dimByKey.get(c.dim);
        if (colDef) val = readText(row[colDef.column], colDef.textPart);
      }
      if (val === null || !c.allowed.has(val)) continue rowLoop;
    }

    // Check measure / date constraints
    if (dateCols.length === 0) {
      if (baseMeasures) {
        // Row matches if at least one needed base measure exists on this row
        const hasAny = [...baseMeasures].some((mk) => {
          if (def.rowCount?.key === mk) return true;
          const mc = measureCols.find((m) => m.key === mk);
          return mc ? readNumber(row[mc.column], mc.scale) !== null : false;
        });
        if (!hasAny) continue;
      }
    } else {
      let dateOk = false;
      for (const dc of relevantDates) {
        const day = readDay(row[dc.column], dc.dateFormat);
        if (!day) continue;
        // Time dimension constraints must match this event day
        const timePass = timeConstraints.every((tc) => tc.allowed.has(timeDimValue(day, tc.dim as TimePart)));
        if (!timePass) continue;
        if (!baseMeasures) {
          dateOk = true;
          break;
        }
        // Check that at least one needed base measure booked on this date has a value
        const hasMeasure = [...baseMeasures].some((mk) => {
          if (dc.key === mk) return true;
          const mc = measureCols.find((m) => m.key === mk && m.bookedBy === dc.column);
          return mc ? readNumber(row[mc.column], mc.scale) !== null : false;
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
