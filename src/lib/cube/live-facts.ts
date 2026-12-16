import "server-only";
import { getCube } from "./cubes";
import { ensureCubes, loadSourceTable, type SourceKind } from "./definition-store";
import { extractCubeData, type MemberPropertiesMap } from "./definition";
import { buildCubeIndex, emptyCubeIndex, type CubeIndex } from "./fact-index";
import type { CubeFact } from "./schema";

/**
 * The facts of a cube: the cube's definition applied to the rows of its source
 * table. This is the one place facts are loaded; a real source (history store,
 * collector) only has to appear as a source table in `definition-store.ts`.
 *
 * `teams` limits the rows to those teams (cubes with a team column); null = all
 * rows. Callers decide that from the viewer's rights BEFORE calling (`cubeScope`).
 */
export type CubeFacts = {
  facts: CubeFact[];
  /** The distinct days of the date columns – the basis of the time hierarchies. */
  days: string[];
  /** Declarative member properties per dimension → member → property. */
  memberProperties: MemberPropertiesMap;
  /** "sample" = generated sample data, "csv" = uploaded file, "api" = API source, "clickhouse" = OLAP table. */
  source: SourceKind;
  sourceLabel: string;
  asOf: string;
};

export type CubeIndexResult = {
  index: CubeIndex;
  source: SourceKind;
  sourceLabel: string;
  asOf: string;
};

/**
 * Shared LRU cache (max 32 entries) keyed by `${cubeId}:${sortedTeamsScope}`.
 *
 * Security & scoping rationale: `cubeScope` runs on the server BEFORE calling
 * `loadCubeFacts` or `loadCubeIndex`, passing only the viewer's allowed `teams`.
 * Both legacy `facts` and the v2 `CubeIndex` are built strictly from those
 * scope-filtered rows and cached per scope key (never shared across scopes), so
 * a per-person cube's member dictionaries, hierarchy trees and inverted postings
 * can never leak rows or member names across team boundaries. Each field
 * (`facts`, `index`) is populated lazily on first demand within the same entry.
 */
type CacheEntry = {
  stamp: string;
  days: string[];
  memberProperties: MemberPropertiesMap;
  facts?: CubeFact[];
  index?: CubeIndex;
};

const MAX_CACHE_ENTRIES = 32;
const cache = new Map<string, CacheEntry>();

function cacheSet(key: string, value: CacheEntry): void {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

export async function loadCubeFacts(cubeId: string, teams: readonly string[] | null): Promise<CubeFacts> {
  const defs = await ensureCubes();
  const def = defs.find((d) => d.id === cubeId);
  const table = def ? await loadSourceTable(def.source) : null;
  if (!def || !table) {
    return { facts: [], days: [], memberProperties: {}, source: "sample", sourceLabel: "–", asOf: new Date().toISOString() };
  }

  // recompute only when the definition or the source changed
  const key = `${cubeId}:${teams ? [...teams].sort().join(",") : "*"}`;
  const stamp = `${def.updatedAt ?? "builtin"}|${table.info.asOf}|${table.info.rowCount}`;
  let facts: CubeFact[];
  let hit = cache.get(key);
  if (!hit || hit.stamp !== stamp) {
    const extracted = extractCubeData(def, table.rows, teams ?? undefined);
    facts = extracted.facts;
    hit = { stamp, ...extracted };
    cacheSet(key, hit);
  } else {
    if (hit.facts) {
      facts = hit.facts;
    } else {
      const extracted = extractCubeData(def, table.rows, teams ?? undefined);
      facts = extracted.facts;
      hit.facts = facts;
    }
    // refresh LRU position
    cacheSet(key, hit);
  }
  return {
    facts,
    days: hit.days,
    memberProperties: hit.memberProperties,
    source: table.info.kind,
    sourceLabel: table.info.label,
    asOf: table.info.asOf,
  };
}

/**
 * Loads (or returns from the shared per-scope LRU) the columnar `CubeIndex`
 * for `cubeId` restricted to `teams` (derived from `cubeScope` by the caller).
 */
export async function loadCubeIndex(cubeId: string, teams: readonly string[] | null): Promise<CubeIndexResult> {
  const defs = await ensureCubes();
  const def = defs.find((d) => d.id === cubeId);
  const table = def ? await loadSourceTable(def.source) : null;
  if (!def || !table) {
    return { index: emptyCubeIndex(cubeId), source: "sample", sourceLabel: "–", asOf: new Date().toISOString() };
  }

  const key = `${cubeId}:${teams ? [...teams].sort().join(",") : "*"}`;
  const stamp = `${def.updatedAt ?? "builtin"}|${table.info.asOf}|${table.info.rowCount}`;
  let index: CubeIndex;
  let hit = cache.get(key);
  if (!hit || hit.stamp !== stamp) {
    index = buildCubeIndex(def, table.rows, teams ?? undefined, getCube(cubeId));
    hit = { stamp, days: index.days, memberProperties: index.memberProperties, index };
    cacheSet(key, hit);
  } else {
    if (hit.index) {
      index = hit.index;
    } else {
      index = buildCubeIndex(def, table.rows, teams ?? undefined, getCube(cubeId));
      hit.index = index;
    }
    cacheSet(key, hit);
  }
  return {
    index,
    source: table.info.kind,
    sourceLabel: table.info.label,
    asOf: table.info.asOf,
  };
}
