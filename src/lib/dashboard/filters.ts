/**
 * Pure Global Dashboard Filters engine (URL-shareable, non-destructive query overrides).
 *
 * Allows any dashboard to filter all compatible cube tiles simultaneously by:
 *   - Time period (any of the 14 relative presets including multi-year `last_24_months`,
 *     `last_3_years`, `last_5_years`, `ytd`, `prev_year_ytd`, or an exact custom `from`..`to` range)
 *   - Team (both seeded and dynamic `TEAM_KEY_RE` white-label teams)
 *
 * Security & compatibility invariants:
 *   - Never mutates saved reports on disk/DB.
 *   - Never weakens server-side `cubeScope` isolation (`runCubeForViewer` always enforces viewer rights).
 *   - Only overrides dimensions actually present in a tile's cube; SQL widgets (`<QuerySql />`) and
 *     `@widget` tiles are left untouched and transparently excluded from `appliedTileCount`.
 *   - Preserves ClickHouse OLAP Phase 2 time comparisons (`shift`, `prevPeriod`, `yearAgo*`) over
 *     filtered windows via `timeFilter` + `shift:base` partition-pruned auxiliary SQL.
 *
 * PURE module: no `fs`, no `next/*`, importable from client, server, and scripts.
 */

import { z } from "zod";
import { TEAM_KEY } from "@/lib/cube/definition";
import type { AnyCubeQuery, CubeQueryV2 } from "@/lib/cube/query";
import { cubeLogicalDimensions, TIME_DIM_KEY, type CubeDef } from "@/lib/cube/schema";
import {
  parseIsoDay,
  RELATIVE_TIME_IDS,
  resolveRelativeTime,
  type RelativeTimeId,
} from "@/lib/cube/time";
import { upgradeQuery } from "@/lib/cube/upgrade";
import { TEAM_KEY_RE } from "@/lib/teams";

const RELATIVE_TIME_SET = new Set<string>(RELATIVE_TIME_IDS);

export const dashboardFilterConfigSchema = z.object({
  /** Show the interactive global filter bar in dashboard view mode (default `true`). */
  enabled: z.boolean().default(true),
  /** Optional default relative time period applied when no URL override is present. */
  defaultPeriod: z.enum(RELATIVE_TIME_IDS).nullable().optional(),
  /** Optional default team key applied when no URL override is present. */
  defaultTeam: z.string().regex(TEAM_KEY_RE).nullable().optional(),
});
export type DashboardFilterConfig = z.infer<typeof dashboardFilterConfigSchema>;

export interface DashboardFilterState {
  /** Active relative preset, `"custom"` when exact `from`/`to` dates are active, or `undefined` (report default). */
  period?: RelativeTimeId | "custom";
  /** Inclusive ISO start day (`YYYY-MM-DD`) when `period === "custom"`. */
  from?: string;
  /** Inclusive ISO end day (`YYYY-MM-DD`) when `period === "custom"`. */
  to?: string;
  /** Active dynamic team key (`TEAM_KEY_RE`), or `undefined` (all teams / report default). */
  team?: string;
  /** True when the user explicitly cleared dashboard defaults via `?filters=none`. */
  cleared?: boolean;
}

export interface DashboardFilterOptionTeam {
  key: string;
  label: string;
}

export interface DashboardFilterMeta {
  hasTimeCube: boolean;
  hasTeamCube: boolean;
  appliedTileCount: number;
  totalCubeTiles: number;
}

export const DASHBOARD_PERIOD_GROUPS: readonly {
  readonly groupKey: "recent" | "multiYear";
  readonly ids: readonly RelativeTimeId[];
}[] = [
  {
    groupKey: "recent",
    ids: [
      "last_30_days",
      "current_week",
      "prev_week",
      "last_4_weeks",
      "current_month",
      "prev_month",
      "last_12_months",
    ],
  },
  {
    groupKey: "multiYear",
    ids: [
      "ytd",
      "prev_year_ytd",
      "current_year",
      "prev_year",
      "last_24_months",
      "last_3_years",
      "last_5_years",
    ],
  },
];

function firstParam(value: string | string[] | undefined): string | undefined {
  if (typeof value === "string") return value.trim() || undefined;
  if (Array.isArray(value)) return typeof value[0] === "string" ? value[0].trim() || undefined : undefined;
  return undefined;
}

function validIsoDay(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return parseIsoDay(value) ? value : undefined;
}

/**
 * Parses and sanitizes dashboard filter URL search params, falling back to optional
 * dashboard defaults unless explicitly cleared (`?filters=none`).
 */
export function parseDashboardFilterParams(
  params: Record<string, string | string[] | undefined>,
  defaults?: DashboardFilterConfig,
): DashboardFilterState {
  if (defaults?.enabled === false) return {};

  const cleared = firstParam(params.filters) === "none";
  if (cleared) return { cleared: true };

  const rawPeriod = firstParam(params.period);
  const rawFrom = validIsoDay(firstParam(params.from));
  const rawTo = validIsoDay(firstParam(params.to));
  const rawTeam = firstParam(params.team);

  const hasExplicitTimeParam =
    rawPeriod !== undefined || rawFrom !== undefined || rawTo !== undefined;

  let period: RelativeTimeId | "custom" | undefined;
  let from: string | undefined;
  let to: string | undefined;

  if (rawPeriod === "none") {
    period = undefined;
  } else if (rawPeriod && RELATIVE_TIME_SET.has(rawPeriod)) {
    period = rawPeriod as RelativeTimeId;
  } else if (rawFrom || rawTo) {
    // Reject inverted exact ranges (`from > to`) cleanly
    if (rawFrom && rawTo && rawFrom > rawTo) {
      period = undefined;
    } else {
      period = "custom";
      from = rawFrom;
      to = rawTo;
    }
  } else if (!hasExplicitTimeParam && defaults?.defaultPeriod && RELATIVE_TIME_SET.has(defaults.defaultPeriod)) {
    period = defaults.defaultPeriod;
  }

  let team: string | undefined;
  if (rawTeam === "none") {
    team = undefined;
  } else if (rawTeam && TEAM_KEY_RE.test(rawTeam)) {
    team = rawTeam;
  } else if (rawTeam === undefined && defaults?.defaultTeam && TEAM_KEY_RE.test(defaults.defaultTeam)) {
    team = defaults.defaultTeam;
  }

  return {
    ...(period ? { period } : {}),
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
    ...(team ? { team } : {}),
  };
}

/** True when at least one global time or team filter is active. */
export function hasActiveDashboardFilter(state: DashboardFilterState | undefined): boolean {
  if (!state) return false;
  return Boolean(state.period || state.from || state.to || state.team);
}

/**
 * Serializes `DashboardFilterState` into clean URL query parameters (empty string when default).
 * Uses `?filters=none` only when explicitly clearing a dashboard that has configured defaults.
 */
export function dashboardFilterQueryString(
  state: DashboardFilterState,
  defaults?: DashboardFilterConfig,
): string {
  const sp = new URLSearchParams();
  const hasDefaults = Boolean(defaults?.defaultPeriod || defaults?.defaultTeam);

  if (!hasActiveDashboardFilter(state)) {
    if (hasDefaults && state.cleared) {
      sp.set("filters", "none");
      return `?${sp.toString()}`;
    }
    return "";
  }

  if (state.period === "custom") {
    if (state.from) sp.set("from", state.from);
    if (state.to) sp.set("to", state.to);
  } else if (state.period) {
    sp.set("period", state.period);
  } else if (defaults?.defaultPeriod) {
    sp.set("period", "none");
  }

  if (state.team) {
    sp.set("team", state.team);
  } else if (defaults?.defaultTeam) {
    sp.set("team", "none");
  }

  const qs = sp.toString();
  return qs ? `?${qs}` : "";
}

/** Resolves the active time filter into concrete inclusive ISO dates `{ from?, to? }` (or `null` when none). */
export function resolveDashboardTimeBounds(
  state: DashboardFilterState | undefined,
  today: string,
): { from?: string; to?: string } | null {
  if (!state) return null;
  if (state.period && state.period !== "custom") {
    const resolved = resolveRelativeTime(state.period, today);
    return { from: resolved.from, to: resolved.to };
  }
  if (state.from || state.to) {
    if (state.from && state.to && state.from > state.to) return null;
    return { ...(state.from ? { from: state.from } : {}), ...(state.to ? { to: state.to } : {}) };
  }
  return null;
}

export type AppliedFilterKind = "time" | "team";

/**
 * Non-destructively applies active `DashboardFilterState` to a tile's cube query.
 * Only overrides dimensions that actually exist on `cube`; returns the original query
 * untouched when no applicable filter is active.
 */
export function applyDashboardFiltersToQuery(
  cube: CubeDef,
  query: AnyCubeQuery,
  state: DashboardFilterState | undefined,
  today: string,
): { query: AnyCubeQuery; applied: AppliedFilterKind[] } {
  if (!hasActiveDashboardFilter(state)) {
    return { query, applied: [] };
  }

  const logicalDims = cubeLogicalDimensions(cube);
  const hasTime = logicalDims.some((d) => d.key === TIME_DIM_KEY);
  const hasTeam = logicalDims.some((d) => d.key === TEAM_KEY);

  const timeBounds = hasTime ? resolveDashboardTimeBounds(state, today) : null;
  const teamKey = hasTeam && state?.team && TEAM_KEY_RE.test(state.team) ? state.team : undefined;

  if (!timeBounds && !teamKey) {
    return { query, applied: [] };
  }

  const base: CubeQueryV2 = upgradeQuery(cube, query);
  const nextDimensions: CubeQueryV2["dimensions"] = { ...base.dimensions };
  const nextPages: string[] = [...(base.pages ?? [])];
  const applied: AppliedFilterKind[] = [];

  if (timeBounds) {
    const prevTime = nextDimensions[TIME_DIM_KEY];
    const nextTime = {
      ...(prevTime ?? { mode: "all" as const }),
      timeFilter: {
        ...(timeBounds.from ? { from: { kind: "exact" as const, day: timeBounds.from } } : {}),
        ...(timeBounds.to ? { to: { kind: "exact" as const, day: timeBounds.to } } : {}),
      },
    };
    // Clear any conflicting Time page-member selection so the global range applies cleanly
    if ("page" in nextTime) {
      delete nextTime.page;
    }
    nextDimensions[TIME_DIM_KEY] = nextTime;
    applied.push("time");
  }

  if (teamKey) {
    const prevTeam = nextDimensions[TEAM_KEY];
    nextDimensions[TEAM_KEY] = {
      ...(prevTeam ?? { mode: "all" as const }),
      page: { members: [{ t: "m", k: teamKey }] },
    };
    if (!nextPages.includes(TEAM_KEY)) {
      nextPages.push(TEAM_KEY);
    }
    applied.push("team");
  }

  return {
    query: {
      ...base,
      dimensions: nextDimensions,
      pages: nextPages,
    },
    applied,
  };
}
