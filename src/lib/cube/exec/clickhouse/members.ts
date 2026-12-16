/**
 * ClickHouse dimension member enumeration & cascading page options (Spec v2.0).
 *
 * Powers `cubeMembersForViewer` (`GET/POST /api/cubes/{cubeId}/members`) directly
 * from ClickHouse without ever loading raw facts into Node.js memory:
 *   - `members` (canonical E4 order, capped at `CUBE_LIMITS.filterMembers = 300`)
 *   - `hierarchies` (v1 time hierarchies derived from distinct event ISO days)
 *   - `properties` (declarative `propertyOf` columns)
 *   - `logicalDimensions` (v2 hierarchies, levels, exact `memberCount`, `hasNone`, `relativeMembers`)
 *   - `cascadingPageMembers` (optional left-to-right page dropdown counts/members)
 */

import type { ClickHouseRunner } from "../../../db/clickhouse";
import type {
  LogicalDimensionHierarchyMembers,
  LogicalDimensionLevelMembers,
  LogicalDimensionMembersInfo,
} from "../../api";
import type { CascadingPageOption } from "../../axes";
import {
  TEAM_KEY,
  TIME_PARTS,
  timeHierarchies,
  type ColumnMapping,
  type CubeDefinition,
  type MemberPropertiesMap,
} from "../../definition";
import { CUBE_LIMITS, prepareCubeQuery, type AnyCubeQuery } from "../../query";
import {
  ALL_MEMBER_KEY,
  cubeLogicalDimensions,
  NONE_MEMBER_KEY,
  WEEKDAY_MEMBERS,
  type CubeDef,
} from "../../schema";
import {
  isTimeLevelKey,
  RELATIVE_TIME_PRESETS,
  timeMemberAt,
  type RelativeTimePreset,
  type TimeLevelKey,
} from "../../time";
import type { StoredClickHouseSource } from "../source-schema";
import { quoteColumn, quoteIdent } from "./compile";

export interface ClickHouseMembersPayload {
  members: Record<string, { key: string; label: string }[]>;
  hierarchies: ReturnType<typeof timeHierarchies>;
  properties: MemberPropertiesMap;
  logicalDimensions: LogicalDimensionMembersInfo[];
  relativeMembers: RelativeTimePreset[];
  cascadingPageMembers?: Record<string, CascadingPageOption>;
}

function normalizedColExpr(mapping: ColumnMapping): string {
  const q = quoteColumn(mapping.column);
  let expr = `if(isNull(${q}), '', trimBoth(toString(${q})))`;
  const tp = mapping.textPart;
  if (tp) {
    if (tp.mode === "first") expr = `substringUTF8(${expr}, 1, ${Number(tp.arg)})`;
    else if (tp.mode === "last") expr = `substringUTF8(${expr}, -${Number(tp.arg)})`;
    else if (tp.mode === "before") {
      const esc = tp.arg.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
      expr = `if(positionUTF8(${expr}, '${esc}') > 0, trimBoth(substringUTF8(${expr}, 1, positionUTF8(${expr}, '${esc}') - 1)), ${expr})`;
    } else if (tp.mode === "after") {
      const esc = tp.arg.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
      expr = `if(positionUTF8(${expr}, '${esc}') > 0, trimBoth(substringUTF8(${expr}, positionUTF8(${expr}, '${esc}') + lengthUTF8('${esc}'))), '')`;
    }
  }
  return `if(${expr} = '', '${NONE_MEMBER_KEY}', ${expr})`;
}

function findDimMapping(def: CubeDefinition, levelKey: string): ColumnMapping | undefined {
  if (levelKey === TEAM_KEY) return def.columns.find((c) => c.role === "team");
  return def.columns.find((c) => c.role === "dimension" && c.key === levelKey);
}

/** Loads all filter-picker member metadata for `cube` directly from ClickHouse. */
export async function loadClickHouseMembers(
  def: CubeDefinition,
  source: Pick<StoredClickHouseSource, "id" | "database" | "table" | "mode">,
  cube: CubeDef,
  teams: readonly string[] | null,
  runner: ClickHouseRunner,
  opts?: { query?: AnyCubeQuery },
): Promise<ClickHouseMembersPayload> {
  const fq = source.database
    ? `${quoteIdent(source.database)}.${quoteIdent(source.table)}`
    : quoteIdent(source.table);
  const finalMod = source.mode === "replacing" ? " FINAL" : "";

  const dateCols = def.columns.filter((c) => c.role === "date");
  const hasDates = dateCols.length > 0;
  const tupleItems = dateCols
    .map(
      (dc) =>
        `(toDate32OrNull(substring(nullIf(trimBoth(toString(${quoteColumn(dc.column)})), ''), 1, 10)), '${dc.column}')`,
    )
    .join(", ");
  const withClause = hasDates ? `WITH arrayFilter(e -> isNotNull(e.1), [${tupleItems}]) AS _ch_events\n` : "";
  const fromClause = hasDates ? `FROM ${fq}${finalMod}\nARRAY JOIN _ch_events AS _ev` : `FROM ${fq}${finalMod}`;

  const params: Record<string, string | readonly string[]> = {};
  const where: string[] = [];

  // 1. Cube rowFilter
  if (def.rowFilter) {
    const qCol = quoteColumn(def.rowFilter.column);
    const trimmed = `trimBoth(toString(${qCol}))`;
    if (def.rowFilter.op === "empty") where.push(`(isNull(${qCol}) OR ${trimmed} = '')`);
    else if (def.rowFilter.op === "notEmpty") where.push(`(isNotNull(${qCol}) AND ${trimmed} != '')`);
    else if (def.rowFilter.op === "equals") {
      params.rf = def.rowFilter.value ?? "";
      where.push(`(isNotNull(${qCol}) AND ${trimmed} = {rf:String})`);
    }
  }

  // 2. Mandatory `cubeScope` team filter
  if (teams !== null) {
    const teamCol = def.columns.find((c) => c.role === "team");
    if (teamCol) {
      if (teams.length === 0) {
        where.push("1 = 0");
      } else {
        params.scopeTeams = [...teams];
        where.push(`${normalizedColExpr(teamCol)} IN {scopeTeams:Array(String)}`);
      }
    }
  }

  const whereSql = where.length > 0 ? `\nWHERE ${where.join("\n  AND ")}` : "";

  // 3. Query distinct ISO days (if date-based cube) + non-time dimension levels in parallel
  const nonTimeDims = cube.dimensions.filter((d) => !isTimeLevelKey(d.key) && d.kind !== "time");

  const daysPromise: Promise<string[]> = hasDates
    ? runner
        .queryRows<{ day?: string }>(
          `${withClause}SELECT DISTINCT formatDateTime(_ev.1, '%Y-%m-%d') AS \`day\`\n${fromClause}${whereSql}\nORDER BY \`day\` ASC`,
          params,
        )
        .then((rows) => rows.map((r) => String(r.day ?? "")).filter(Boolean))
    : Promise.resolve([]);

  interface DimEnumResult {
    key: string;
    keys: string[];
    hasNone: boolean;
    totalCount: number;
  }

  const dimPromises: Promise<DimEnumResult>[] = nonTimeDims.map(async (d) => {
    const colMap = findDimMapping(def, d.key);
    if (!colMap) return { key: d.key, keys: [], hasNone: false, totalCount: 0 };
    const kExpr = normalizedColExpr(colMap);
    const ordExpr = hasDates ? "min(toInt64(toRelativeDayNum(_ev.1)))" : `min(${kExpr})`;
    const sql =
      `${withClause}SELECT ${kExpr} AS \`k\`, ${ordExpr} AS \`ord\`\n` +
      `${fromClause}${whereSql}\nGROUP BY \`k\`\nORDER BY \`ord\` ASC, \`k\` ASC\nLIMIT ${CUBE_LIMITS.filterMembers + 1}`;
    const rows = await runner.queryRows<{ k?: string }>(sql, params);
    const rawKeys = rows.map((r) => String(r.k ?? NONE_MEMBER_KEY));
    const hasNone = rawKeys.includes(NONE_MEMBER_KEY);
    const regular = rawKeys.filter((k) => k !== NONE_MEMBER_KEY);

    // Canonical E4 order: fixedMembers first, then data order, `__NONE__` last
    const ordered: string[] = [];
    const seen = new Set<string>();
    if (d.members && d.members.length > 0) {
      const present = new Set(regular);
      for (const fm of d.members) {
        if (present.has(fm) && !seen.has(fm)) {
          ordered.push(fm);
          seen.add(fm);
        }
      }
    }
    for (const k of regular) {
      if (!seen.has(k)) {
        ordered.push(k);
        seen.add(k);
      }
    }
    if (hasNone) ordered.push(NONE_MEMBER_KEY);

    return {
      key: d.key,
      keys: ordered.slice(0, CUBE_LIMITS.filterMembers + (hasNone ? 1 : 0)),
      hasNone,
      totalCount: ordered.length,
    };
  });

  // 4. Member properties (`propertyOf`)
  const propCols = def.columns.filter((c) => c.role !== "ignore" && c.propertyOf && c.key);
  const propPromises = propCols.map(async (pc) => {
    const parentDim = findDimMapping(def, pc.propertyOf!);
    if (!parentDim) return null;
    const pExpr = normalizedColExpr(parentDim);
    const vCol = quoteColumn(pc.column);
    const sql =
      `${withClause}SELECT ${pExpr} AS \`k\`, any(trimBoth(toString(${vCol}))) AS \`v\`\n` +
      `${fromClause}${whereSql}\nGROUP BY \`k\`\nLIMIT ${CUBE_LIMITS.filterMembers}`;
    const rows = await runner.queryRows<{ k?: string; v?: string }>(sql, params);
    return { dimKey: pc.propertyOf!, propKey: pc.key!, rows };
  });

  const [days, dimResults, propResults] = await Promise.all([
    daysPromise,
    Promise.all(dimPromises),
    Promise.all(propPromises),
  ]);

  // Build levelKeys map across both non-time and time levels
  const levelMap = new Map<string, { keys: string[]; hasNone: boolean }>();
  for (const dr of dimResults) {
    levelMap.set(dr.key, { keys: dr.keys, hasNone: dr.hasNone });
  }
  if (hasDates) {
    const timeLevels: TimeLevelKey[] = ["Jahr", "Quartal", "Monat", "Tag", "IsoJahr", "IsoWoche", "Wochentag", "Zeit"];
    for (const tl of timeLevels) {
      if (tl === "Wochentag") {
        const present = new Set(days.map((d) => timeMemberAt(d, "Wochentag")));
        levelMap.set(tl, { keys: WEEKDAY_MEMBERS.filter((w) => present.has(w)), hasNone: false });
      } else {
        const seen = new Set<string>();
        const list: string[] = [];
        for (const day of days) {
          const mk = timeMemberAt(day, tl);
          if (!seen.has(mk)) {
            seen.add(mk);
            list.push(mk);
          }
        }
        levelMap.set(tl, { keys: list, hasNone: false });
      }
    }
  }

  // Build `members` (same format as `dimensionMembers` in engine.ts)
  const members: Record<string, { key: string; label: string }[]> = {};
  for (const d of cube.dimensions) {
    const entry = levelMap.get(d.key);
    if (!entry) {
      members[d.key] = [];
      continue;
    }
    members[d.key] = entry.keys
      .filter((k) => k !== NONE_MEMBER_KEY)
      .slice(0, CUBE_LIMITS.filterMembers)
      .map((k) => ({ key: k, label: d.memberLabels?.[k] ?? k }));
  }

  // Build `hierarchies` (v1 time hierarchies)
  const parts = TIME_PARTS.filter((p) => cube.dimensions.some((d) => d.kind === "time" && d.key === p));
  const hierarchies = days.length > 0 ? timeHierarchies(days, parts) : {};

  // Build `properties`
  const properties: MemberPropertiesMap = {};
  for (const pr of propResults) {
    if (!pr) continue;
    const dimProps = (properties[pr.dimKey] ??= {});
    for (const r of pr.rows) {
      const k = String(r.k ?? "");
      const v = String(r.v ?? "");
      if (!k || k === NONE_MEMBER_KEY || !v) continue;
      const memberMap = (dimProps[k] ??= {});
      memberMap[pr.propKey] = v;
    }
  }

  // Build `logicalDimensions` (same format as `buildLogicalDimensionMembers` in api.ts)
  const logicalDimensions: LogicalDimensionMembersInfo[] = cubeLogicalDimensions(cube).map((ld) => {
    const hList: LogicalDimensionHierarchyMembers[] = ld.hierarchies.map((h) => ({
      key: h.key,
      label: h.label,
      allMemberKey: ALL_MEMBER_KEY,
      allMemberLabel: h.allMemberLabel,
      levels: h.levels.map((lvl): LogicalDimensionLevelMembers => {
        const entry = levelMap.get(lvl.key);
        const list = entry ? [...entry.keys] : lvl.members ? [...lvl.members] : [];
        return {
          key: lvl.key,
          label: lvl.label,
          memberCount: list.length,
          members: list,
          ...(lvl.memberLabels ? { memberLabels: lvl.memberLabels } : {}),
          ...(entry?.hasNone ? { hasNone: true } : {}),
        };
      }),
    }));
    return {
      key: ld.key,
      label: ld.label,
      kind: ld.kind,
      ...(ld.group ? { group: ld.group } : {}),
      defaultHierarchy: ld.defaultHierarchy,
      hierarchies: hList,
      ...(ld.kind === "time" ? { relativeMembers: [...RELATIVE_TIME_PRESETS] } : {}),
    };
  });

  // Optional `cascadingPageMembers` when `query` is passed
  let cascadingPageMembers: Record<string, CascadingPageOption> | undefined;
  if (opts?.query) {
    const prep = prepareCubeQuery(cube, opts.query);
    if (prep.ok && prep.prepared.query.pages && prep.prepared.query.pages.length > 0) {
      cascadingPageMembers = {};
      for (const pageDim of prep.prepared.query.pages) {
        const ld = logicalDimensions.find((d) => d.key === pageDim);
        const spec = prep.prepared.query.dimensions[pageDim];
        const hier = ld?.hierarchies.find((h) => h.key === (spec?.hierarchy ?? ld.defaultHierarchy)) ?? ld?.hierarchies[0];
        const lvl = hier?.levels.find((l) => l.key === spec?.level) ?? hier?.levels[0];
        if (!ld || !hier || !lvl) continue;
        const byLevel: Record<string, string[]> = {};
        for (const hl of hier.levels) {
          byLevel[hl.key] = [...hl.members];
        }
        cascadingPageMembers[pageDim] = {
          dim: pageDim,
          hierarchy: hier.key,
          keys: [...lvl.members],
          labels: lvl.members.map((k) => lvl.memberLabels?.[k] ?? k),
          byLevel,
        };
      }
    }
  }

  return {
    members,
    hierarchies,
    properties,
    logicalDimensions,
    relativeMembers: hasDates ? [...RELATIVE_TIME_PRESETS] : [],
    ...(cascadingPageMembers ? { cascadingPageMembers } : {}),
  };
}
