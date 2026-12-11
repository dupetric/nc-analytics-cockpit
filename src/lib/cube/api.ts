/**
 * Cube API – serialization helpers for the REST endpoints under `/api/cubes`.
 *
 * The metadata endpoints are deliberately thin: they read the schema straight
 * from the `CUBES` registry (no team data involved) and hand it on to the
 * frontend / other apps without ever exposing internal DB structures. The
 * serializers live here so every route and the smoke tests in
 * `scripts/cube-check.ts` and `scripts/olap-v2-check.ts` share one implementation.
 *
 * PURE module: no `fs`, no `next/*`, importable from server routes and scripts.
 */

import type { CubeIndex } from "./fact-index";
import {
  ALL_MEMBER_KEY,
  cubeLogicalDimensions,
  type CubeDef,
  type CubeDimension,
  type CubeLogicalDimension,
  type CubeMeasure,
} from "./schema";
import { RELATIVE_TIME_PRESETS, type RelativeTimePreset } from "./time";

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
  /** Present only for calculated measures – the expression (see schema.ts). */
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
  /** First-class v2 logical dimensions with hierarchies, levels and All/`(none)` metadata. */
  logicalDimensions?: CubeLogicalDimension[];
  /** Relative time member presets when the cube has a Time dimension. */
  relativeTimePresets?: RelativeTimePreset[];
  measures: CubeMeasureInfo[];
  /** Per-person cube: only for people with the per-person right in the team. */
  perPerson?: boolean;
}

export interface LogicalDimensionLevelMembers {
  key: string;
  label: string;
  memberCount: number;
  members: string[];
  memberLabels?: Record<string, string>;
  hasNone?: boolean;
}

export interface LogicalDimensionHierarchyMembers {
  key: string;
  label: string;
  allMemberKey: string;
  allMemberLabel: string;
  levels: LogicalDimensionLevelMembers[];
}

export interface LogicalDimensionMembersInfo {
  key: string;
  label: string;
  kind: "category" | "time";
  group?: string;
  defaultHierarchy: string;
  hierarchies: LogicalDimensionHierarchyMembers[];
  relativeMembers?: RelativeTimePreset[];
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

/** v2 logical dimensions with hierarchies and levels for `/api/cubes/{cubeId}/dimensions`. */
export function logicalDimensionsInfo(cube: CubeDef): CubeLogicalDimension[] {
  return cubeLogicalDimensions(cube);
}

/**
 * Builds per-logical-dimension hierarchy/level member lists, counts, All member
 * metadata, `(none)` presence flags and relative time presets from `CubeIndex`.
 */
export function buildLogicalDimensionMembers(cube: CubeDef, index: CubeIndex): LogicalDimensionMembersInfo[] {
  const logicalDims = cubeLogicalDimensions(cube);
  return logicalDims.map((ld) => {
    const hierarchies: LogicalDimensionHierarchyMembers[] = ld.hierarchies.map((h) => ({
      key: h.key,
      label: h.label,
      allMemberKey: ALL_MEMBER_KEY,
      allMemberLabel: h.allMemberLabel,
      levels: h.levels.map((lvl) => {
        const col = index.levels.get(lvl.key);
        const members = col ? [...col.keys] : lvl.members ? [...lvl.members] : [];
        const hasNone = col ? col.noneId >= 0 : false;
        return {
          key: lvl.key,
          label: lvl.label,
          memberCount: members.length,
          members,
          ...(lvl.memberLabels ? { memberLabels: lvl.memberLabels } : {}),
          ...(hasNone ? { hasNone: true } : {}),
        };
      }),
    }));
    return {
      key: ld.key,
      label: ld.label,
      kind: ld.kind,
      ...(ld.group ? { group: ld.group } : {}),
      defaultHierarchy: ld.defaultHierarchy,
      hierarchies,
      ...(ld.kind === "time" ? { relativeMembers: [...RELATIVE_TIME_PRESETS] } : {}),
    };
  });
}

/** Full schema for `GET /api/cubes/{cubeId}/metadata` (and the bare `{cubeId}` alias). */
export function cubeMetadata(cube: CubeDef): CubeMetadataResponse {
  const logicalDimensions = cubeLogicalDimensions(cube);
  const hasTime = logicalDimensions.some((d) => d.kind === "time");
  return {
    id: cube.id,
    label: cube.label,
    description: cube.description,
    dimensions: cube.dimensions.map(dimensionInfo),
    logicalDimensions,
    ...(hasTime ? { relativeTimePresets: [...RELATIVE_TIME_PRESETS] } : {}),
    measures: cube.measures.map(measureInfo),
    ...(cube.perPerson ? { perPerson: true } : {}),
  };
}
