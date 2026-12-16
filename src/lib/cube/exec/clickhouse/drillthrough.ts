/**
 * ClickHouse flat SQL drill-through (Spec v2.0, Section 5.4 / S5).
 *
 * Emits a flat, non-aggregated `SELECT` over the source table (or `ARRAY JOIN`
 * event view for date-based cubes), strictly enforcing:
 *   - `cubeScope` team filter (`WHERE team IN {pN:Array(String)}`)
 *   - cube `rowFilter`, query filters, `timeFilter`, and clicked cell coordinates
 *   - mapped columns only (`role !== "ignore"`), never exposing unmapped source fields
 *   - hard `LIMIT <= DRILL_THROUGH_MAX_LIMIT` (200)
 */

import type { ClickHouseRunner } from "../../../db/clickhouse";
import {
  TEAM_KEY,
  type ColumnMapping,
  type CubeDefinition,
} from "../../definition";
import {
  DRILL_THROUGH_DEFAULT_LIMIT,
  DRILL_THROUGH_MAX_LIMIT,
  type DrillThroughCell,
  type DrillThroughColumn,
  type DrillThroughCoord,
  type DrillThroughResult,
} from "../../drillthrough";
import { prepareCubeQuery, type AnyCubeQuery } from "../../query";
import {
  ALL_MEMBER_KEY,
  NONE_MEMBER_KEY,
  TIME_DIM_KEY,
  type CubeDef,
} from "../../schema";
import {
  isTimeLevelKey,
  resolveRelativeTime,
  resolveTimeFilter,
  timeMemberRange,
  todayBerlin,
  type RelativeTimeId,
  type TimeLevelKey,
} from "../../time";
import type { StoredClickHouseSource } from "../source-schema";
import { quoteColumn, quoteIdent, timeLevelSql } from "./compile";

function findMappingForDim(def: CubeDefinition, dimKey: string): ColumnMapping | undefined {
  if (dimKey === TEAM_KEY) return def.columns.find((c) => c.role === "team");
  return def.columns.find((c) => c.role === "dimension" && c.key === dimKey);
}

function buildDrillSql(
  def: CubeDefinition,
  source: Pick<StoredClickHouseSource, "id" | "database" | "table" | "mode">,
  cube: CubeDef,
  query: AnyCubeQuery,
  cell: DrillThroughCell,
  teams: readonly string[] | null,
  limit: number,
  today: string,
): {
  sql: string;
  countSql: string;
  params: Record<string, string | number | readonly string[]>;
  columns: DrillThroughColumn[];
} | { error: string } {
  const prep = prepareCubeQuery(cube, query);
  if (!prep.ok) return { error: prep.error };
  const q = prep.prepared.query;

  const params: Record<string, string | number | readonly string[]> = {};
  let pIdx = 0;
  const bind = (type: "String" | "Array(String)", value: string | readonly string[]): string => {
    const name = `p${pIdx++}`;
    params[name] = value;
    return `{${name}:${type}}`;
  };

  // Projected columns: mapped columns only (`role !== "ignore"`), deduplicated by source column
  const seenCols = new Set<string>();
  const columns: DrillThroughColumn[] = [];
  const selectExprs: string[] = [];
  for (const c of def.columns) {
    if (c.role === "ignore") continue;
    if (seenCols.has(c.column)) continue;
    seenCols.add(c.column);
    const colKey = c.column;
    const colLabel = c.label ?? (c.role === "team" ? "Team" : c.column);
    columns.push({ key: colKey, label: colLabel });
    selectExprs.push(`${quoteColumn(c.column)} AS ${quoteColumn(colKey)}`);
  }

  const dateCols = def.columns.filter((c) => c.role === "date");
  const hasDates = dateCols.length > 0;
  const tableRef = source.database
    ? `${quoteIdent(source.database)}.${quoteIdent(source.table)}`
    : quoteIdent(source.table);
  const finalMod = source.mode === "replacing" ? " FINAL" : "";

  let withClause = "";
  let fromClause = `FROM ${tableRef}${finalMod}`;
  if (hasDates) {
    const tupleItems = dateCols
      .map((dc) => `(toDate32OrNull(substring(nullIf(trimBoth(toString(${quoteColumn(dc.column)})), ''), 1, 10)), '${dc.column}')`)
      .join(", ");
    withClause = `WITH arrayFilter(e -> isNotNull(e.1), [${tupleItems}]) AS _ch_events\n`;
    fromClause = `FROM ${tableRef}${finalMod}\nARRAY JOIN _ch_events AS _ev`;
  }

  const where: string[] = [];

  // 1. Cube rowFilter
  if (def.rowFilter) {
    const qCol = quoteColumn(def.rowFilter.column);
    const trimmed = `trimBoth(toString(${qCol}))`;
    if (def.rowFilter.op === "empty") where.push(`(isNull(${qCol}) OR ${trimmed} = '')`);
    else if (def.rowFilter.op === "notEmpty") where.push(`(isNotNull(${qCol}) AND ${trimmed} != '')`);
    else if (def.rowFilter.op === "equals") {
      where.push(`(isNotNull(${qCol}) AND ${trimmed} = ${bind("String", def.rowFilter.value ?? "")})`);
    }
  }

  // 2. Mandatory `cubeScope` team filter
  if (teams !== null) {
    const teamCol = def.columns.find((c) => c.role === "team");
    if (teamCol) {
      if (teams.length === 0) {
        where.push("1 = 0");
      } else {
        const expr = `if(isNull(${quoteColumn(teamCol.column)}), '${NONE_MEMBER_KEY}', if(trimBoth(toString(${quoteColumn(teamCol.column)})) = '', '${NONE_MEMBER_KEY}', trimBoth(toString(${quoteColumn(teamCol.column)}))))`;
        where.push(`${expr} IN ${bind("Array(String)", [...teams])}`);
      }
    }
  }

  // 3. Query dimension filters & timeFilter
  for (const [dimKey, spec] of Object.entries(q.dimensions)) {
    const isTime = dimKey === TIME_DIM_KEY || isTimeLevelKey(dimKey);
    if (spec.timeFilter && hasDates) {
      const bounds = resolveTimeFilter(spec.timeFilter, today);
      if (bounds.from) where.push(`_ev.1 >= toDate32(${bind("String", bounds.from)})`);
      if (bounds.to) where.push(`_ev.1 <= toDate32(${bind("String", bounds.to)})`);
    }
    if (spec.mode === "members" && spec.members && spec.members.length > 0 && !spec.members.some((m) => m.t === "all")) {
      const orParts: string[] = [];
      const exactKeys: string[] = [];
      for (const ref of spec.members) {
        if (ref.t === "rel" && hasDates) {
          const rg = resolveRelativeTime(ref.id, today);
          orParts.push(`(_ev.1 >= toDate32(${bind("String", rg.from)}) AND _ev.1 <= toDate32(${bind("String", rg.to)}))`);
        } else if (ref.t === "m") {
          const lvl = ref.l ?? spec.level ?? dimKey;
          if (isTime && hasDates) {
            const rg = timeMemberRange(lvl, ref.k);
            if (rg) {
              orParts.push(`(_ev.1 >= toDate32(${bind("String", rg.from)}) AND _ev.1 <= toDate32(${bind("String", rg.to)}))`);
              continue;
            }
          }
          exactKeys.push(ref.k);
        }
      }
      if (exactKeys.length > 0) {
        const lvl = spec.level ?? dimKey;
        if (isTime && hasDates && isTimeLevelKey(lvl)) {
          orParts.push(`${timeLevelSql(lvl, "_ev.1").keyExpr} IN ${bind("Array(String)", exactKeys)}`);
        } else {
          const colMap = findMappingForDim(def, lvl);
          if (colMap) {
            const colExpr = `if(isNull(${quoteColumn(colMap.column)}), '${NONE_MEMBER_KEY}', if(trimBoth(toString(${quoteColumn(colMap.column)})) = '', '${NONE_MEMBER_KEY}', trimBoth(toString(${quoteColumn(colMap.column)}))))`;
            orParts.push(`${colExpr} IN ${bind("Array(String)", exactKeys)}`);
          }
        }
      }
      if (orParts.length > 0) where.push(`(${orParts.join(" OR ")})`);
    }
  }

  // 4. Clicked cell coordinates
  const coords: DrillThroughCoord[] = [
    ...(cell.rows ?? []),
    ...(cell.columns ?? []),
    ...(cell.column ? [cell.column] : []),
  ];
  for (const coord of coords) {
    if (!coord.member || coord.member === ALL_MEMBER_KEY) continue;
    const isTime = coord.dim === TIME_DIM_KEY || isTimeLevelKey(coord.dim) || (coord.level !== undefined && isTimeLevelKey(coord.level));
    if (isTime && hasDates) {
      if (coord.member.startsWith("rel:")) {
        const relId = coord.member.slice(4) as RelativeTimeId;
        const rg = resolveRelativeTime(relId, today);
        where.push(`(_ev.1 >= toDate32(${bind("String", rg.from)}) AND _ev.1 <= toDate32(${bind("String", rg.to)}))`);
        continue;
      }
      const lvl = (coord.level ?? (isTimeLevelKey(coord.dim) ? coord.dim : "Monat")) as TimeLevelKey;
      const rg = timeMemberRange(lvl, coord.member);
      if (rg) {
        where.push(`(_ev.1 >= toDate32(${bind("String", rg.from)}) AND _ev.1 <= toDate32(${bind("String", rg.to)}))`);
      } else {
        where.push(`${timeLevelSql(lvl, "_ev.1").keyExpr} = ${bind("String", coord.member)}`);
      }
    } else {
      const colMap = findMappingForDim(def, coord.level ?? coord.dim);
      if (colMap) {
        const colExpr = `if(isNull(${quoteColumn(colMap.column)}), '${NONE_MEMBER_KEY}', if(trimBoth(toString(${quoteColumn(colMap.column)})) = '', '${NONE_MEMBER_KEY}', trimBoth(toString(${quoteColumn(colMap.column)}))))`;
        where.push(`${colExpr} = ${bind("String", coord.member)}`);
      }
    }
  }

  // 5. Clicked measure booking date filter (when applicable)
  if (cell.measure && hasDates) {
    const dc = def.columns.find((c) => c.role === "date" && c.key === cell.measure);
    if (dc) {
      where.push(`_ev.2 = ${bind("String", dc.column)}`);
    } else {
      const mc = def.columns.find((c) => c.role === "measure" && c.key === cell.measure);
      if (mc?.bookedBy) {
        where.push(`_ev.2 = ${bind("String", mc.bookedBy)}`);
      }
    }
  }

  const whereSql = where.length > 0 ? `\nWHERE ${where.join("\n  AND ")}` : "";
  const sql = `${withClause}SELECT\n  ${selectExprs.join(",\n  ")}\n${fromClause}${whereSql}\nLIMIT ${limit + 1}`;
  const countSql = `${withClause}SELECT toInt64(count()) AS \`total\`\n${fromClause}${whereSql}`;

  return { sql, countSql, params, columns };
}

/** Executes a flat, scoped ClickHouse drill-through query. */
export async function executeClickHouseDrillThrough(
  def: CubeDefinition,
  source: Pick<StoredClickHouseSource, "id" | "database" | "table" | "mode">,
  cube: CubeDef,
  query: AnyCubeQuery,
  cell: DrillThroughCell,
  teams: readonly string[] | null,
  runner: ClickHouseRunner,
  opts?: { limit?: number; today?: string },
): Promise<{ ok: true; result: DrillThroughResult } | { ok: false; error: string }> {
  const limit = Math.min(Math.max(1, opts?.limit ?? DRILL_THROUGH_DEFAULT_LIMIT), DRILL_THROUGH_MAX_LIMIT);
  const today = opts?.today ?? todayBerlin();
  const built = buildDrillSql(def, source, cube, query, cell, teams, limit, today);
  if ("error" in built) return { ok: false, error: built.error };

  const [rawRows, countRows] = await Promise.all([
    runner.queryRows<Record<string, unknown>>(built.sql, built.params),
    runner.queryRows<{ total?: string | number }>(built.countSql, built.params),
  ]);

  const truncated = rawRows.length > limit;
  const sliced = truncated ? rawRows.slice(0, limit) : rawRows;
  const totalRows = Number(countRows[0]?.total ?? sliced.length);

  const rows: Record<string, string | number | null>[] = sliced.map((r) => {
    const out: Record<string, string | number | null> = {};
    for (const col of built.columns) {
      const v = r[col.key];
      if (v === null || v === undefined || v === "") out[col.key] = null;
      else if (typeof v === "number") out[col.key] = v;
      else out[col.key] = String(v);
    }
    return out;
  });

  return {
    ok: true,
    result: {
      columns: built.columns,
      rows,
      totalRows,
      truncated,
    },
  };
}
