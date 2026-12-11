/**
 * Cube API – serialization helpers for the REST endpoints under `/api/cubes`.
 *
 * The metadata endpoints are deliberately thin: they read the schema straight
 * from the `CUBES` registry (no team data involved) and hand it on to the
 * frontend / other apps without ever exposing internal DB structures. The
 * serializers live here so every route and the smoke tests in
 * `scripts/cube-check.ts` share exactly one implementation.
 */

import type { CubeDef, CubeDimension, CubeMeasure } from "./schema";

export interface CubeListEntry {
  id: string;
  label: string;
  description: string;
  /** Dimension keys of the cube (e.g. ["Queue", "Alter"]). */
  dimensions: string[];
  /** Measure keys of the cube (e.g. ["offene"]). */
  measures: string[];
}

export interface CubeDimensionInfo {
  key: string;
  label: string;
  members?: string[];
  memberLabels?: Record<string, string>;
  properties?: { key: string; label: string; from?: string }[];
  kind?: "category" | "time";
  description?: string;
  /** Time hierarchy: the levels of the group, on the coarsest level only. */
  levels?: { key: string; label: string }[];
}

export interface CubeMeasureInfo {
  key: string;
  label: string;
  aggregate?: string;
  decimals?: number;
  /** Present only for calculated measures – the `+ - * /` expression (see schema.ts). */
  calculated?: string;
  unit?: string;
  description?: string;
  /** Legacy measure: still valid in old reports, not offered in the report builder. */
  hidden?: boolean;
}

export interface CubeMetadataResponse {
  id: string;
  label: string;
  description: string;
  dimensions: CubeDimensionInfo[];
  measures: CubeMeasureInfo[];
  /** Per-person cube: only for people with the per-person right in the team. */
  perPerson?: boolean;
}

export function dimensionInfo(d: CubeDimension): CubeDimensionInfo {
  return {
    key: d.key,
    label: d.label,
    ...(d.members ? { members: d.members } : {}),
    ...(d.memberLabels ? { memberLabels: d.memberLabels } : {}),
    ...(d.properties?.length ? { properties: d.properties } : {}),
    ...(d.kind ? { kind: d.kind } : {}),
    ...(d.description ? { description: d.description } : {}),
    ...(d.levels ? { levels: d.levels } : {}),
  };
}

export function measureInfo(m: CubeMeasure): CubeMeasureInfo {
  return {
    key: m.key,
    label: m.label,
    ...(m.aggregate ? { aggregate: m.aggregate } : {}),
    ...(m.decimals !== undefined ? { decimals: m.decimals } : {}),
    ...(m.calculated ? { calculated: m.calculated } : {}),
    ...(m.unit ? { unit: m.unit } : {}),
    ...(m.description ? { description: m.description } : {}),
    ...(m.hidden ? { hidden: true } : {}),
  };
}

/** Lean list item for `GET /api/cubes`. */
export function cubeListEntry(cube: CubeDef): CubeListEntry {
  return {
    id: cube.id,
    label: cube.label,
    description: cube.description,
    dimensions: cube.dimensions.map((d) => d.key),
    measures: cube.measures.map((m) => m.key),
  };
}

/** Full schema for `GET /api/cubes/{cubeId}/metadata` (and the bare `{cubeId}` alias). */
export function cubeMetadata(cube: CubeDef): CubeMetadataResponse {
  return {
    id: cube.id,
    label: cube.label,
    description: cube.description,
    dimensions: cube.dimensions.map(dimensionInfo),
    measures: cube.measures.map(measureInfo),
    ...(cube.perPerson ? { perPerson: true } : {}),
  };
}
