/**
 * MDX-subset evaluator (sandbox).
 *
 * Aggregates a cube's facts according to a parsed query and returns a flat
 * result grid – the shape the `QueryCube` widget will render. The evaluator is
 * purely declarative: it only knows the dimension/measure names declared in the
 * cube schema and never executes code or touches any data beyond the extracted
 * facts passed in.
 */

import { ALL_ROWS_DIM, MdxQueryError, type MdxQuery } from "./mdx";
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

  const aggregate = (measureKey: string, rowKey: string): number | null => {
    const rows = whereFacts.filter(
      (f) => f.measure === measureKey && (dimAll || f.dims[dim!.key] === rowKey),
    );
    if (!rows.length) return null;
    const m = cubeMeasure(cube, measureKey)!;
    const decimals = m.decimals ?? (m.aggregate === "avg" ? 1 : 0);
    if (m.aggregate === "avg") return round(rows.reduce((s, f) => s + f.value, 0) / rows.length, decimals);
    return round(rows.reduce((s, f) => s + f.value, 0), decimals);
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
    values: q.measures.map((mk) => aggregate(mk, key)),
  }));

  return {
    cubeId: cube.id,
    cubeLabel: cube.label,
    columns: q.measures.map((mk) => cubeMeasure(cube, mk)!.label),
    rows,
  };
}
