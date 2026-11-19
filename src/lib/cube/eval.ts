/**
 * MDX-subset evaluator (sandbox).
 *
 * Aggregates a cube's facts according to a parsed query and returns a flat
 * result grid – the shape the `QueryCube` widget will render. The evaluator is
 * purely declarative: it only knows the dimension/measure names declared in the
 * cube schema and never executes code or touches any data beyond the extracted
 * facts passed in.
 *
 * Calculated measures (a cube measure with `calculated`) are evaluated AFTER
 * row aggregation – classic MDX semantics – by resolving the referenced base
 * (or calculated) measures for the same row. The expressions themselves are
 * parsed by `expr.ts` (`+ - * /`, parentheses, measure references only).
 */

import { ALL_ROWS_DIM, MdxQueryError, type MdxQuery } from "./mdx";
import { calcRefs, evalCalcExpr, parseCalcExpr, type ExprNode } from "./expr";
import type { CubeDef, CubeDimension, CubeFact } from "./schema";
import { cubeDimension, cubeMeasure } from "./schema";

export interface CubeResultRow {
  key: string;
  label: string;
  /** One value per selected measure (COLUMNS); null = no facts contributed. */
  values: (number | null)[];
}

export interface CubeResult {
  cubeId: string;
  cubeLabel: string;
  /** Measure labels, in query order. */
  columns: string[];
  rows: CubeResultRow[];
}

function round(v: number, decimals: number): number {
  const f = 10 ** decimals;
  return Math.round(v * f) / f;
}

function memberLabel(dim: CubeDimension, key: string): string {
  return dim.memberLabels?.[key] ?? key;
}

function measureDecimals(cube: CubeDef, key: string): number {
  const m = cubeMeasure(cube, key)!;
  if (m.decimals !== undefined) return m.decimals;
  return m.calculated ? 1 : m.aggregate === "avg" ? 1 : 0;
}

/** Distinct members of a dimension present in the facts, schema-discovered order first. */
function discoveredMembers(dim: CubeDimension, facts: CubeFact[]): string[] {
  const seen = new Set<string>();
  const extras: string[] = [];
  for (const f of facts) {
    const v = f.dims[dim.key];
    if (v === undefined || seen.has(v)) continue;
    seen.add(v);
    if (!(dim.members ?? []).includes(v)) extras.push(v);
  }
  return [...(dim.members ?? []).filter((m) => seen.has(m)), ...extras];
}

/**
 * Pre-parses all calculated measures of a cube and verifies the dependency
 * graph is acyclic. Throws `MdxQueryError` on unknown measure references
 * (done inside `parseCalcExpr`) or a cycle, so the publish guard blocks both.
 */
function computedMeasures(cube: CubeDef): Map<string, ExprNode> {
  const ast = new Map<string, ExprNode>();
  const defs = new Map<string, string[]>();
  for (const m of cube.measures) {
    if (!m.calculated) continue;
    ast.set(m.key, parseCalcExpr(m.calculated, cube));
    defs.set(m.key, calcRefs(ast.get(m.key)!));
  }

  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (key: string): void => {
    if (visited.has(key)) return;
    if (visiting.has(key)) {
      throw new MdxQueryError(`Zirkuläre Abhängigkeit unter den berechneten Measures des Cubes „[${cube.id}]“.`);
    }
    visiting.add(key);
    for (const dep of defs.get(key) ?? []) {
      if (defs.has(dep)) visit(dep);
    }
    visiting.delete(key);
    visited.add(key);
  };
  for (const key of defs.keys()) visit(key);
  return ast;
}

/**
 * Validates the query against the cube schema and runs the aggregation.
 * Throws `MdxQueryError` on any unknown dim/measure/member so the same code can
 * serve as the publish guard for cube queries.
 */
export function executeMdx(cube: CubeDef, facts: CubeFact[], q: MdxQuery): CubeResult {
  for (const key of q.measures) {
    if (!cubeMeasure(cube, key)) {
      throw new MdxQueryError(`Unbekanntes Measure „{Measures.${key}}“ im Cube „[${cube.id}]“.`);
    }
  }

  const calc = computedMeasures(cube);

  const dimAll = q.rows.dim === ALL_ROWS_DIM;
  const dim = dimAll ? undefined : cubeDimension(cube, q.rows.dim);
  if (!dimAll && !dim) {
    throw new MdxQueryError(`Unbekannte Dimension „[${q.rows.dim}]“ im Cube „[${cube.id}]“.`);
  }

  if (q.where) {
    const wd = cubeDimension(cube, q.where.dim);
    if (!wd) throw new MdxQueryError(`Unbekannte Dimension „[${q.where.dim}]“ im WHERE.`);
    if (wd.members && !wd.members.includes(q.where.member)) {
      throw new MdxQueryError(`Unbekanntes Mitglied „[${wd.key}].[${q.where.member}]“.`);
    }
  }

  // Member validation for explicit row members (only for statically known dims).
  if (!dimAll && !q.rows.all && dim?.members) {
    for (const m of q.rows.members ?? []) {
      if (!dim.members.includes(m)) {
        throw new MdxQueryError(`Unbekanntes Mitglied „[${dim.key}].[${m}]“.`);
      }
    }
  }

  const whereFacts = q.where ? facts.filter((f) => f.dims[q.where!.dim] === q.where!.member) : facts;

  // Raw (unrounded) value of a measure for one row key. Calculated measures
  // resolve their referenced measures for the SAME row key.
  const raw = (measureKey: string, rowKey: string): number | null => {
    if (calc.has(measureKey)) {
      return evalCalcExpr(calc.get(measureKey)!, (ref) => raw(ref, rowKey));
    }    const rows = whereFacts.filter((f) => f.measure === measureKey && (dimAll || f.dims[dim!.key] === rowKey));
    if (!rows.length) return null;
    const m = cubeMeasure(cube, measureKey)!;
    if (m.aggregate === "avg") return rows.reduce((s, f) => s + f.value, 0) / rows.length;
    return rows.reduce((s, f) => s + f.value, 0);
  };

  let rowKeys: string[];
  if (dimAll) {
    rowKeys = ["gesamt"];
  } else if (q.rows.all) {
    rowKeys = discoveredMembers(dim!, whereFacts);
  } else {
    rowKeys = q.rows.members ?? [];
  }

  const rows: CubeResultRow[] = rowKeys.map((key) => ({
    key,
    label: dimAll ? "Gesamt" : memberLabel(dim!, key),
    values: q.measures.map((mk) => {
      const v = raw(mk, key);
      return v === null ? null : round(v, measureDecimals(cube, mk));
    }),
  }));

  return {
    cubeId: cube.id,
    cubeLabel: cube.label,
    columns: q.measures.map((mk) => cubeMeasure(cube, mk)!.label),
    rows,
  };
}
