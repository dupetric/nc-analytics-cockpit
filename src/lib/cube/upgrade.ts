/**
 * Pure v1 -> v2 query upgrade bridge (`upgradeQuery`).
 *
 * Converts any stored v1 `CubeQuery` (or legacy MDX query via `fromMdx`) into a
 * lossless `CubeQueryV2` with `compat: "v1"`, while leaving native v2 queries
 * untouched (idempotent). This guarantees ONE single execution path without
 * breaking stored reports or changing v1 serialization.
 *
 * PURE module: no `fs`, no `next/*`, importable from client, server and scripts.
 */

import type {
  AnyCubeQuery,
  AxisEntry,
  CubeQueryV1,
  CubeQueryV2,
  DimensionSpec,
  MemberRef,
} from "./query";
import { CALCULATED_MEMBER_KEY, MEASURES_DIM, resolveLegacyDim, type CubeDef } from "./schema";

interface ResolvedV1Dim {
  dimKey: string;
  hierarchyKey: string;
  isDefaultHierarchy: boolean;
  levelKey: string;
  /** True when the v1 key names a sub-level of a multi-level or Time dimension (needs `fixedLevel` / `l`). */
  isSubLevel: boolean;
}

function resolveV1Dim(cube: CubeDef, legacyKey: string): ResolvedV1Dim {
  const hit = resolveLegacyDim(cube, legacyKey);
  if (!hit) {
    return {
      dimKey: legacyKey,
      hierarchyKey: "default",
      isDefaultHierarchy: true,
      levelKey: legacyKey,
      isSubLevel: false,
    };
  }
  const isSubLevel =
    hit.dim.kind === "time" ||
    hit.dim.key !== hit.level.key ||
    hit.dim.legacyKeys.length > 1;
  return {
    dimKey: hit.dim.key,
    hierarchyKey: hit.hierarchy.key,
    isDefaultHierarchy: hit.hierarchy.key === hit.dim.defaultHierarchy,
    levelKey: hit.level.key,
    isSubLevel,
  };
}

/** Intersects duplicate v1 filter entries targeting the same legacy dimension key (matching engine/pageFilterLine). */
function intersectV1Filters(filters: CubeQueryV1["filters"]): Map<string, string[]> {
  const byDim = new Map<string, string[][]>();
  for (const f of filters) {
    const list = byDim.get(f.dim);
    if (list) list.push(f.members);
    else byDim.set(f.dim, [f.members]);
  }
  const out = new Map<string, string[]>();
  for (const [dim, lists] of byDim) {
    const first = lists[0];
    if (!first) continue;
    if (lists.length === 1) {
      out.set(dim, [...first]);
    } else {
      const rest = lists.slice(1);
      out.set(
        dim,
        first.filter((m) => rest.every((r) => r.includes(m))),
      );
    }
  }
  return out;
}

function toMemberRef(memberKey: string, levelKey: string, isSubLevel: boolean): MemberRef {
  if (CALCULATED_MEMBER_KEY.test(memberKey)) {
    return { t: "cm", k: memberKey };
  }
  return isSubLevel ? { t: "m", k: memberKey, l: levelKey } : { t: "m", k: memberKey };
}

function appendPageMembers(spec: DimensionSpec, refs: MemberRef[]): void {
  if (!spec.page) {
    spec.page = { members: [...refs] };
    return;
  }
  const existingKeys = new Set(spec.page.members.map((m) => JSON.stringify(m)));
  for (const r of refs) {
    const sig = JSON.stringify(r);
    if (!existingKeys.has(sig)) {
      spec.page.members.push(r);
      existingKeys.add(sig);
    }
  }
}

/** Type guard distinguishing v2 structured queries (`v: 2`) from v1 queries. */
export function isCubeQueryV2(q: AnyCubeQuery): q is CubeQueryV2 {
  return "v" in q && q.v === 2;
}

/**
 * Pure upgrade function: converts a v1 `CubeQuery` into `CubeQueryV2` (`compat: "v1"`).
 * Idempotent for v2 queries (returns `q` unchanged).
 */
export function upgradeQuery(cube: CubeDef, q: AnyCubeQuery): CubeQueryV2 {
  if (isCubeQueryV2(q)) return q;
  const v1: CubeQueryV1 = q;

  const filterMap = intersectV1Filters(v1.filters);

  const axisEntryFor = (legacyKey: string): AxisEntry => {
    const r = resolveV1Dim(cube, legacyKey);
    return r.isSubLevel ? { dim: r.dimKey, fixedLevel: r.levelKey } : { dim: r.dimKey };
  };

  // Rule 1 & 2: rows + columns (Measures sits innermost on columns in v1)
  const rows: AxisEntry[] = v1.rows.map(axisEntryFor);
  const columns: AxisEntry[] = [...v1.columns.map(axisEntryFor), { dim: MEASURES_DIM }];

  const axisCountByDim = new Map<string, number>();
  for (const legacyKey of [...v1.rows, ...v1.columns]) {
    const r = resolveV1Dim(cube, legacyKey);
    axisCountByDim.set(r.dimKey, (axisCountByDim.get(r.dimKey) ?? 0) + 1);
  }

  // Rule 3: build per-dimension specs for axis dimensions first, then page filters
  const dimensions: Record<string, DimensionSpec> = {};

  for (const legacyKey of [...v1.rows, ...v1.columns]) {
    const r = resolveV1Dim(cube, legacyKey);
    const filtered = filterMap.get(legacyKey);
    const multiOnAxis = (axisCountByDim.get(r.dimKey) ?? 0) > 1;
    const existing = dimensions[r.dimKey];

    if (!existing) {
      if (filtered !== undefined && !multiOnAxis) {
        dimensions[r.dimKey] = {
          ...(!r.isDefaultHierarchy ? { hierarchy: r.hierarchyKey } : {}),
          mode: "members",
          level: r.levelKey,
          members: filtered.map((m) => toMemberRef(m, r.levelKey, r.isSubLevel)),
        };
      } else {
        const spec: DimensionSpec = {
          ...(!r.isDefaultHierarchy ? { hierarchy: r.hierarchyKey } : {}),
          mode: "level",
          level: r.levelKey,
        };
        if (filtered !== undefined && multiOnAxis) {
          appendPageMembers(
            spec,
            filtered.map((m) => toMemberRef(m, r.levelKey, r.isSubLevel)),
          );
        }
        dimensions[r.dimKey] = spec;
      }
    } else {
      // Multiple legacy levels of one logical dim on axes (e.g. rows: ["Jahr", "Monat"] or ["firstname", "lastname"])
      existing.level = r.levelKey;
      if (filtered !== undefined) {
        appendPageMembers(
          existing,
          filtered.map((m) => toMemberRef(m, r.levelKey, r.isSubLevel)),
        );
      }
    }
  }

  // Explicit v1 pages + implicit filters on non-axis dimensions (matching `pageDims` / `pageFilterLine`)
  const explicitPages = v1.pages ?? [];
  const onAxisLegacy = new Set<string>([...v1.rows, ...v1.columns]);
  const v1PageKeys: string[] = [];
  const seenV1Pages = new Set<string>();
  for (const k of [...explicitPages, ...v1.filters.map((f) => f.dim).filter((d) => !onAxisLegacy.has(d))]) {
    if (!seenV1Pages.has(k)) {
      seenV1Pages.add(k);
      v1PageKeys.push(k);
    }
  }

  const pages: string[] = [];
  for (const legacyKey of v1PageKeys) {
    const r = resolveV1Dim(cube, legacyKey);
    if (!pages.includes(r.dimKey)) pages.push(r.dimKey);
    const filtered = filterMap.get(legacyKey);
    const refs = filtered !== undefined ? filtered.map((m) => toMemberRef(m, r.levelKey, r.isSubLevel)) : undefined;
    const existing = dimensions[r.dimKey];
    if (!existing) {
      dimensions[r.dimKey] = {
        ...(!r.isDefaultHierarchy ? { hierarchy: r.hierarchyKey } : {}),
        mode: "all",
        ...(refs !== undefined ? { page: { members: refs } } : {}),
      };
    } else if (refs !== undefined) {
      appendPageMembers(existing, refs);
    }
  }

  // Rule 4: flags, calcs, rowFilters, top, sort, limit, calculated, calculatedMembers, memberLabels
  const out: CubeQueryV2 = {
    v: 2,
    compat: "v1",
    measures: [...v1.measures],
    rows,
    columns,
    ...(pages.length > 0 ? { pages } : {}),
    dimensions,
  };

  if (v1.showEmpty) {
    out.nonEmpty = { rows: false };
  }
  if (v1.rowFilters?.length) {
    out.rowFilters = v1.rowFilters.map((f) => ({
      target: "measure",
      measure: f.measure,
      ...(f.member !== undefined ? { colCoord: [f.member] } : {}),
      op: f.op,
      value: f.value,
      ...(f.value2 !== undefined ? { value2: f.value2 } : {}),
    }));
  }
  if (v1.calcs?.length) {
    out.calcs = v1.calcs.map((c) => ({
      of: c.of,
      fn: c.fn,
      scope: c.fn === "pctOfTotal" ? "visible" : "dimension",
    }));
  }
  if (v1.top) {
    out.top = {
      measure: v1.top.measure,
      ...(v1.top.member !== undefined ? { colCoord: [v1.top.member] } : {}),
      n: v1.top.n,
      dir: v1.top.dir,
    };
  }
  if (v1.sort) {
    out.sort = {
      by: v1.sort.by,
      dir: v1.sort.dir,
      ...(v1.sort.member !== undefined ? { colCoord: [v1.sort.member] } : {}),
      ...(v1.sort.total ? { total: true } : {}),
    };
  }
  if (v1.limit !== undefined) {
    out.limit = v1.limit;
  }
  if (v1.totalRow === false || v1.totalColumn === true) {
    out.totals = {
      rows: v1.totalRow !== false,
      columns: v1.totalColumn === true,
    };
  }
  if (v1.calculated?.length) {
    out.calculated = v1.calculated.map((c) => ({
      key: c.key,
      label: c.label,
      expr: c.expr,
      ...(c.unit !== undefined ? { unit: c.unit } : {}),
      ...(c.decimals !== undefined ? { decimals: c.decimals } : {}),
    }));
  }
  if (v1.calculatedMembers?.length) {
    out.calculatedMembers = v1.calculatedMembers.map((cm) => {
      const r = resolveV1Dim(cube, cm.dim);
      return {
        dim: r.dimKey,
        ...(!r.isDefaultHierarchy ? { hierarchy: r.hierarchyKey } : {}),
        key: cm.key,
        label: cm.label,
        ...(cm.members?.length ? { members: [...cm.members] } : {}),
        ...(cm.expr !== undefined ? { expr: cm.expr } : {}),
        ...(cm.unit !== undefined ? { unit: cm.unit } : {}),
        ...(cm.decimals !== undefined ? { decimals: cm.decimals } : {}),
      };
    });
  }
  if (v1.memberLabels && Object.keys(v1.memberLabels).length > 0) {
    const remapped: Record<string, Record<string, string>> = {};
    for (const [legacyKey, map] of Object.entries(v1.memberLabels)) {
      const r = resolveV1Dim(cube, legacyKey);
      remapped[r.dimKey] = { ...(remapped[r.dimKey] ?? {}), ...map };
    }
    out.memberLabels = remapped;
  }

  return out;
}
