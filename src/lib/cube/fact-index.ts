/**
 * Columnar fact & hierarchy index (`CubeIndex`) for the v2 OLAP engine.
 *
 * Replaces per-measure `CubeFact` object duplication with dictionary-encoded
 * typed arrays (`Int32Array` for dimension levels, `Float64Array` for numeric
 * measures, `Int32Array` + dictionary for `distinctCount` measures), CSR
 * inverted indexes (`offsets` + `postings`) and precomputed hierarchy trees
 * rooted at `ALL_MEMBER_KEY` (`__ALL__`) with explicit `NONE_MEMBER_KEY`
 * (`__NONE__`) branches for missing source values.
 *
 * Complexity (N = fact event slots, L = levels, M = base measures):
 * - Build: O(N * (L + M) + N log N) time (N log N only for sorting dated events),
 *   O(N * (L + M)) memory in typed arrays (~6 MB at 50k rows vs ~60 MB for CubeFact[]).
 * - Inverted-index lookup: O(1) zero-copy subarray view via `postingsOf`.
 * - Multi-dimension tuple intersection: O(|A| + |B|) over sorted `Int32Array`s.
 * - Time range filter: O(log N + K) via binary search over chronologically sorted days.
 *
 * PURE module: no `fs`, no `next/*`, importable from client, server and scripts.
 */

import {
  cubeFromDefinition,
  isEmpty,
  readDay,
  readNumber,
  readText,
  rowBelongsToCube,
  TEAM_KEY,
  type ColumnMapping,
  type CubeDefinition,
  type MemberPropertiesMap,
  type SourceRow,
} from "./definition";
import {
  ALL_MEMBER_KEY,
  cubeLogicalDimensions,
  NONE_MEMBER_KEY,
  NONE_MEMBER_LABEL,
  WEEKDAY_MEMBERS,
  type CubeDef,
  type CubeFact,
  type CubeHierarchy,
  type CubeLevel,
} from "./schema";
import { TIME_LEVEL_KEYS, timeMemberAt, timeMemberRange } from "./time";

/** Dictionary-encoded level column with CSR inverted index over fact slots. */
export interface LevelColumn {
  /** Level key, e.g. "Queue", "Jahr", "Quartal", "Monat", "IsoWoche", "Tag", "firstname". */
  levelKey: string;
  /** Logical dimension key this level belongs to, e.g. "Queue", "Time", "Person". */
  dimKey: string;
  /** Member keys per dense integer ID (`0..keys.length-1`) in canonical display order (`__NONE__` last). */
  keys: string[];
  /** Display labels per dense integer ID. */
  labels: string[];
  /** Lookup member key -> dense integer ID. */
  keyToId: ReadonlyMap<string, number>;
  /** Integer ID of `NONE_MEMBER_KEY` if present in this column, else `-1`. */
  noneId: number;
  /** Length = `factCount`. Member ID of each fact slot. */
  rowMemberIds: Int32Array;
  /** CSR offset table of length `keys.length + 1`. */
  offsets: Int32Array;
  /** CSR postings array of length `factCount` (each member's slice is strictly sorted ascending). */
  postings: Int32Array;
}

/** One node in a precomputed hierarchy tree (from All root down to finest level). */
export interface HierarchyTreeNode {
  dimKey: string;
  hierarchyKey: string;
  /** Level key, or `ALL_MEMBER_KEY` on the synthetic root node. */
  levelKey: string;
  /** Member key (e.g. `"__ALL__"`, `"2026"`, `"Q1 2026"`, `"__NONE__"`). */
  key: string;
  /** Display label (e.g. `"All Time"`, `"2026"`, `"(none)"`). */
  label: string;
  /** Unique tree path, e.g. `"__ALL__"`, `"Jahr:2026"`, `"Jahr:2026/Quartal:Q1 2026"`. */
  path: string;
  /** 0 = All root, 1 = coarsest level, ..., L = finest level. */
  depth: number;
  /** Dense member ID in `LevelColumn` (`-1` on the All root). */
  memberId: number;
  /** Direct children in canonical order (empty on leaves). */
  children: HierarchyTreeNode[];
  /** Deduplicated sorted IDs of all finest-level members under this node. */
  leafMemberIds: Int32Array;
}

/** Precomputed hierarchy tree for one `(logicalDim, hierarchy)` pair. */
export interface HierarchyTree {
  dimKey: string;
  hierarchyKey: string;
  levels: string[];
  root: HierarchyTreeNode;
  /** Lookup any node by its unique tree path (`"__ALL__"`, `"Jahr:2026"`, ...). */
  byPath: ReadonlyMap<string, HierarchyTreeNode>;
  /** Nodes grouped by level key in canonical depth-first order. */
  byLevel: ReadonlyMap<string, HierarchyTreeNode[]>;
  /** Nodes grouped by `levelKey -> memberKey -> nodes[]` (length > 1 only for non-strict multi-level dims). */
  byLevelMember: ReadonlyMap<string, ReadonlyMap<string, HierarchyTreeNode[]>>;
}

export interface NumericMeasureColumn {
  kind: "numeric";
  key: string;
  aggregate: "sum" | "avg" | "min" | "max";
  /** Length = `factCount`. `NaN` indicates no value for this fact slot. */
  values: Float64Array;
}

export interface DistinctMeasureColumn {
  kind: "distinctCount";
  key: string;
  aggregate: "distinctCount";
  /** Distinct non-empty text values (`0..dict.length-1`). */
  dict: string[];
  /** Length = `factCount`. `-1` indicates empty/null (ignored by `distinctCount`). */
  valueIds: Int32Array;
}

export type MeasureColumn = NumericMeasureColumn | DistinctMeasureColumn;

export interface CubeIndex {
  cubeId: string;
  factCount: number;
  hasTime: boolean;
  /** Sorted distinct ISO days `"YYYY-MM-DD"` present in the cube's date columns. */
  uniqueDays: string[];
  /** Length = `factCount` (when `hasTime`), indices into `uniqueDays` (monotonically non-decreasing when `daysSorted !== false`). */
  rowDayIds: Int32Array;
  /** False only when bridged from unsorted hand-crafted `CubeFact[]` (triggers linear range scan instead of binary search). */
  daysSorted?: boolean;
  /** Alias of `uniqueDays` (matching `daysFromRows` semantics). */
  days: string[];
  /** Level columns keyed by level key. */
  levels: ReadonlyMap<string, LevelColumn>;
  /** Hierarchy trees keyed by `${dimKey}:${hierarchyKey}`. */
  hierarchies: ReadonlyMap<string, HierarchyTree>;
  /** Base measure columns keyed by measure key. */
  measures: ReadonlyMap<string, MeasureColumn>;
  /** Declarative member properties (`propertyOf`) per dimension -> member -> property -> value. */
  memberProperties: MemberPropertiesMap;
}

export interface AggResult {
  sum: number;
  count: number;
  min: number;
  max: number;
  value: number | null;
}

/** Returns an empty `CubeIndex` (used when a cube or source table is missing). */
export function emptyCubeIndex(cubeId: string): CubeIndex {
  return {
    cubeId,
    factCount: 0,
    hasTime: false,
    uniqueDays: [],
    rowDayIds: new Int32Array(0),
    days: [],
    levels: new Map(),
    hierarchies: new Map(),
    measures: new Map(),
    memberProperties: {},
  };
}

/** Zero-copy view of sorted fact indices belonging to `memberId` in `col`. */
export function postingsOf(col: LevelColumn, memberId: number): Int32Array {
  if (memberId < 0 || memberId >= col.keys.length) return new Int32Array(0);
  const start = col.offsets[memberId] ?? 0;
  const end = col.offsets[memberId + 1] ?? start;
  return col.postings.subarray(start, end);
}

/** Two-pointer intersection of two strictly ascending `Int32Array` posting lists. */
export function intersectSorted(a: Int32Array, b: Int32Array): Int32Array {
  const maxLen = Math.min(a.length, b.length);
  if (maxLen === 0) return new Int32Array(0);
  const out = new Int32Array(maxLen);
  let i = 0;
  let j = 0;
  let k = 0;
  while (i < a.length && j < b.length) {
    const va = a[i];
    const vb = b[j];
    if (va === undefined || vb === undefined) break;
    if (va === vb) {
      out[k++] = va;
      i++;
      j++;
    } else if (va < vb) {
      i++;
    } else {
      j++;
    }
  }
  return k === maxLen ? out : out.subarray(0, k);
}

/** Looks up a precomputed hierarchy tree by logical dimension key and hierarchy key. */
export function hierarchyTree(
  index: CubeIndex,
  dimKey: string,
  hierarchyKey = "default",
): HierarchyTree | undefined {
  return index.hierarchies.get(`${dimKey}:${hierarchyKey}`);
}

function lowerBound(arr: Int32Array, target: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const v = arr[mid];
    if (v !== undefined && v < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function upperBound(arr: Int32Array, target: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const v = arr[mid];
    if (v !== undefined && v <= target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Returns the sorted fact indices whose event day lies in `[fromDay, toDay]` (inclusive).
 * Uses O(log N) binary search over the chronologically sorted `rowDayIds`.
 */
export function filterFactsByTimeRange(
  index: CubeIndex,
  fromDay?: string,
  toDay?: string,
): Int32Array {
  if (!index.hasTime || index.factCount === 0 || index.uniqueDays.length === 0) {
    return new Int32Array(0);
  }
  let loDay = 0;
  if (fromDay !== undefined) {
    while (loDay < index.uniqueDays.length) {
      const d = index.uniqueDays[loDay];
      if (d !== undefined && d >= fromDay) break;
      loDay++;
    }
  }
  let hiDay = index.uniqueDays.length - 1;
  if (toDay !== undefined) {
    while (hiDay >= 0) {
      const d = index.uniqueDays[hiDay];
      if (d !== undefined && d <= toDay) break;
      hiDay--;
    }
  }
  if (loDay > hiDay) return new Int32Array(0);

  if (index.daysSorted === false) {
    const hits: number[] = [];
    for (let fi = 0; fi < index.factCount; fi++) {
      const did = index.rowDayIds[fi];
      if (did !== undefined && did >= loDay && did <= hiDay) hits.push(fi);
    }
    return Int32Array.from(hits);
  }

  const start = lowerBound(index.rowDayIds, loDay);
  const end = upperBound(index.rowDayIds, hiDay);
  if (start >= end) return new Int32Array(0);
  const out = new Int32Array(end - start);
  for (let i = 0; i < out.length; i++) out[i] = start + i;
  return out;
}

/**
 * Aggregates one base measure over `factIndices` (or all facts when omitted).
 * Supports `sum`, `avg`, `min`, `max` and `distinctCount` (ignoring empty/`-1` values).
 */
export function aggregateMeasure(
  index: CubeIndex,
  measureKey: string,
  factIndices?: ArrayLike<number>,
): AggResult {
  const empty: AggResult = { sum: 0, count: 0, min: Infinity, max: -Infinity, value: null };
  const col = index.measures.get(measureKey);
  if (!col || index.factCount === 0) return empty;

  const len = factIndices ? factIndices.length : index.factCount;
  if (len === 0) return empty;

  if (col.kind === "distinctCount") {
    const seen = new Uint8Array(col.dict.length);
    let count = 0;
    for (let k = 0; k < len; k++) {
      const fi = factIndices ? factIndices[k] : k;
      if (fi === undefined) continue;
      const vid = col.valueIds[fi];
      if (vid !== undefined && vid >= 0 && seen[vid] === 0) {
        seen[vid] = 1;
        count++;
      }
    }
    return count === 0 ? empty : { sum: count, count, min: count, max: count, value: count };
  }

  let sum = 0;
  let count = 0;
  let min = Infinity;
  let max = -Infinity;
  for (let k = 0; k < len; k++) {
    const fi = factIndices ? factIndices[k] : k;
    if (fi === undefined) continue;
    const v = col.values[fi];
    if (v === undefined || Number.isNaN(v)) continue;
    sum += v;
    count++;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  if (count === 0) return empty;
  let value: number;
  switch (col.aggregate) {
    case "avg":
      value = sum / count;
      break;
    case "min":
      value = min;
      break;
    case "max":
      value = max;
      break;
    default:
      value = sum;
      break;
  }
  if (value === 0) value = 0; // normalize -0
  return { sum, count, min, max, value };
}

// ── Building LevelColumn CSR inverted index & HierarchyTree ──────────────────

function buildInvertedIndex(rowMemberIds: Int32Array, memberCount: number): { offsets: Int32Array; postings: Int32Array } {
  const counts = new Int32Array(memberCount);
  for (let i = 0; i < rowMemberIds.length; i++) {
    const mid = rowMemberIds[i];
    if (mid !== undefined && mid >= 0 && mid < memberCount) {
      counts[mid] = (counts[mid] ?? 0) + 1;
    }
  }
  const offsets = new Int32Array(memberCount + 1);
  for (let m = 0; m < memberCount; m++) {
    offsets[m + 1] = (offsets[m] ?? 0) + (counts[m] ?? 0);
  }
  const cursor = offsets.slice(0, memberCount);
  const postings = new Int32Array(rowMemberIds.length);
  for (let i = 0; i < rowMemberIds.length; i++) {
    const mid = rowMemberIds[i];
    if (mid !== undefined && mid >= 0 && mid < memberCount) {
      const pos = cursor[mid] ?? 0;
      postings[pos] = i;
      cursor[mid] = pos + 1;
    }
  }
  return { offsets, postings };
}

function buildLevelColumn(
  levelKey: string,
  dimKey: string,
  canonicalKeys: string[],
  memberLabels: Record<string, string> | undefined,
  rowMemberIds: Int32Array,
): LevelColumn {
  const keyToId = new Map<string, number>();
  const labels: string[] = [];
  let noneId = -1;
  for (let id = 0; id < canonicalKeys.length; id++) {
    const k = canonicalKeys[id];
    if (k === undefined) continue;
    keyToId.set(k, id);
    if (k === NONE_MEMBER_KEY) {
      noneId = id;
      labels.push(NONE_MEMBER_LABEL);
    } else {
      labels.push(memberLabels?.[k] ?? k);
    }
  }
  const { offsets, postings } = buildInvertedIndex(rowMemberIds, canonicalKeys.length);
  return {
    levelKey,
    dimKey,
    keys: canonicalKeys,
    labels,
    keyToId,
    noneId,
    rowMemberIds,
    offsets,
    postings,
  };
}

function buildHierarchyTree(
  dimKey: string,
  hierarchy: CubeHierarchy,
  levelsMap: ReadonlyMap<string, LevelColumn>,
  factCount: number,
): HierarchyTree {
  const levelKeys = hierarchy.levels.map((l) => l.key);
  const levelCols: LevelColumn[] = [];
  for (const lk of levelKeys) {
    const col = levelsMap.get(lk);
    if (col) levelCols.push(col);
  }

  const root: HierarchyTreeNode = {
    dimKey,
    hierarchyKey: hierarchy.key,
    levelKey: ALL_MEMBER_KEY,
    key: ALL_MEMBER_KEY,
    label: hierarchy.allMemberLabel,
    path: ALL_MEMBER_KEY,
    depth: 0,
    memberId: -1,
    children: [],
    leafMemberIds: new Int32Array(0),
  };

  const byPath = new Map<string, HierarchyTreeNode>([[ALL_MEMBER_KEY, root]]);
  const byLevel = new Map<string, HierarchyTreeNode[]>();
  const byLevelMember = new Map<string, Map<string, HierarchyTreeNode[]>>();
  for (const lk of levelKeys) {
    byLevel.set(lk, []);
    byLevelMember.set(lk, new Map());
  }

  const presentLevelKeys = levelCols.map((c) => c.levelKey);

  if (factCount > 0 && levelCols.length > 0) {
    if (levelCols.length === 1) {
      const col = levelCols[0];
      const levelList = col ? byLevel.get(col.levelKey) : undefined;
      const memberMap = col ? byLevelMember.get(col.levelKey) : undefined;
      if (col && levelList && memberMap) {
        const allLeafIds = new Int32Array(col.keys.length);
        for (let id = 0; id < col.keys.length; id++) {
          const k = col.keys[id];
          const lbl = col.labels[id];
          if (k === undefined || lbl === undefined) continue;
          allLeafIds[id] = id;
          const path = `${col.levelKey}:${k}`;
          const node: HierarchyTreeNode = {
            dimKey,
            hierarchyKey: hierarchy.key,
            levelKey: col.levelKey,
            key: k,
            label: lbl,
            path,
            depth: 1,
            memberId: id,
            children: [],
            leafMemberIds: Int32Array.of(id),
          };
          root.children.push(node);
          byPath.set(path, node);
          levelList.push(node);
          memberMap.set(k, [node]);
        }
        root.leafMemberIds = allLeafIds;
      }
    } else {
      // Multi-level hierarchy: build tree from observed fact paths, then sort children canonically by memberId
      const childLookup = new Map<string, Map<number, HierarchyTreeNode>>();
      for (let fi = 0; fi < factCount; fi++) {
        let parent = root;
        for (let depthIdx = 0; depthIdx < levelCols.length; depthIdx++) {
          const col = levelCols[depthIdx];
          if (!col) break;
          const mid = col.rowMemberIds[fi];
          if (mid === undefined) break;
          let childrenByMid = childLookup.get(parent.path);
          if (!childrenByMid) {
            childrenByMid = new Map();
            childLookup.set(parent.path, childrenByMid);
          }
          let child = childrenByMid.get(mid);
          if (!child) {
            const k = col.keys[mid] ?? "";
            const lbl = col.labels[mid] ?? k;
            const path = depthIdx === 0 ? `${col.levelKey}:${k}` : `${parent.path}/${col.levelKey}:${k}`;
            child = {
              dimKey,
              hierarchyKey: hierarchy.key,
              levelKey: col.levelKey,
              key: k,
              label: lbl,
              path,
              depth: depthIdx + 1,
              memberId: mid,
              children: [],
              leafMemberIds: new Int32Array(0),
            };
            childrenByMid.set(mid, child);
            parent.children.push(child);
            byPath.set(path, child);
          }
          parent = child;
        }
      }

      // Sort children canonically, collect depth-first level listings, and compute leafMemberIds bottom-up
      const finalize = (node: HierarchyTreeNode): number[] => {
        if (node.children.length === 0) {
          if (node.depth === levelCols.length && node.memberId >= 0) {
            node.leafMemberIds = Int32Array.of(node.memberId);
            return [node.memberId];
          }
          return [];
        }
        node.children.sort((a, b) => a.memberId - b.memberId);
        const leafSet = new Set<number>();
        for (const ch of node.children) {
          const lvlList = byLevel.get(ch.levelKey);
          if (lvlList) lvlList.push(ch);
          const mMap = byLevelMember.get(ch.levelKey);
          if (mMap) {
            const existing = mMap.get(ch.key);
            if (existing) existing.push(ch);
            else mMap.set(ch.key, [ch]);
          }
          for (const lid of finalize(ch)) leafSet.add(lid);
        }
        const sortedLeaves = [...leafSet].sort((a, b) => a - b);
        node.leafMemberIds = Int32Array.from(sortedLeaves);
        return sortedLeaves;
      };
      finalize(root);
    }
  }

  return {
    dimKey,
    hierarchyKey: hierarchy.key,
    levels: presentLevelKeys.length > 0 ? presentLevelKeys : levelKeys,
    root,
    byPath,
    byLevel,
    byLevelMember,
  };
}

// ── Main builder: source rows -> columnar CubeIndex ──────────────────────────

interface NonTimeLevelSpec {
  levelKey: string;
  dimKey: string;
  sourceColumn: string;
  isTeam: boolean;
  textPart?: ColumnMapping["textPart"];
  fixedMembers?: string[];
  memberLabels?: Record<string, string>;
}

interface MeasureBuildSpec {
  key: string;
  kind: "rowCount" | "dateCount" | "numeric" | "distinctCount";
  aggregate: "sum" | "avg" | "min" | "max" | "distinctCount";
  sourceColumn?: string;
  bookedBy?: string;
  scale?: ColumnMapping["scale"];
  textPart?: ColumnMapping["textPart"];
}

/**
 * Builds a columnar `CubeIndex` from the exact same rows as `factsFromRows`
 * (`rowBelongsToCube` enforces `teams` scope and cube `rowFilter`).
 *
 * Security: callers on the server MUST derive `teams` via `cubeScope` BEFORE
 * calling this function so per-person cubes never ingest unauthorized teams.
 */
export function buildCubeIndex(
  def: CubeDefinition,
  rows: SourceRow[],
  teams?: readonly string[],
  cubeDef?: CubeDef,
): CubeIndex {
  const cube = cubeDef ?? cubeFromDefinition(def);
  const logicalDims = cubeLogicalDimensions(cube);

  // Map every level key -> logical dim key and schema CubeLevel metadata
  const levelToDimKey = new Map<string, string>();
  const levelMeta = new Map<string, CubeLevel>();
  for (const ld of logicalDims) {
    for (const h of ld.hierarchies) {
      for (const l of h.levels) {
        if (!levelToDimKey.has(l.key)) levelToDimKey.set(l.key, ld.key);
        if (!levelMeta.has(l.key)) levelMeta.set(l.key, l);
      }
    }
  }

  const teamCol = def.columns.find((c) => c.role === "team");
  const dimCols = def.columns.filter((c) => c.role === "dimension" && c.key);
  const dateCols = def.columns.filter((c) => c.role === "date");
  const measureCols = def.columns.filter((c) => c.role === "measure" && c.key);
  const propCols = def.columns.filter((c) => c.role !== "ignore" && c.propertyOf && c.key);

  // Non-time level specs
  const nonTimeSpecs: NonTimeLevelSpec[] = [];
  if (teamCol) {
    const meta = levelMeta.get(TEAM_KEY);
    nonTimeSpecs.push({
      levelKey: TEAM_KEY,
      dimKey: levelToDimKey.get(TEAM_KEY) ?? TEAM_KEY,
      sourceColumn: teamCol.column,
      isTeam: true,
      fixedMembers: meta?.members,
      memberLabels: teamCol.memberLabels ?? meta?.memberLabels,
    });
  }
  for (const d of dimCols) {
    if (!d.key) continue;
    const key = d.key;
    const meta = levelMeta.get(key);
    nonTimeSpecs.push({
      levelKey: key,
      dimKey: levelToDimKey.get(key) ?? key,
      sourceColumn: d.column,
      isTeam: false,
      textPart: d.textPart,
      fixedMembers: d.members ?? meta?.members,
      memberLabels: d.memberLabels ?? meta?.memberLabels,
    });
  }

  // Base measure specs
  const measureSpecs: MeasureBuildSpec[] = [];
  if (def.rowCount) {
    measureSpecs.push({ key: def.rowCount.key, kind: "rowCount", aggregate: "sum" });
  }
  for (const d of dateCols) {
    if (d.key) {
      measureSpecs.push({ key: d.key, kind: "dateCount", aggregate: "sum", sourceColumn: d.column, bookedBy: d.column });
    }
  }
  for (const m of measureCols) {
    if (!m.key) continue;
    const key = m.key;
    const agg = m.aggregate ?? "sum";
    measureSpecs.push({
      key,
      kind: agg === "distinctCount" ? "distinctCount" : "numeric",
      aggregate: agg,
      sourceColumn: m.column,
      bookedBy: m.bookedBy,
      scale: m.scale,
      textPart: m.textPart,
    });
  }

  // Raw per-level string interning during pass 1
  const rawKeysPerLevel: string[][] = nonTimeSpecs.map(() => []);
  const rawMapPerLevel: Map<string, number>[] = nonTimeSpecs.map(() => new Map());
  const internLevel = (lvlIdx: number, val: string): number => {
    const map = rawMapPerLevel[lvlIdx];
    const list = rawKeysPerLevel[lvlIdx];
    if (!map || !list) return 0;
    const hit = map.get(val);
    if (hit !== undefined) return hit;
    const id = list.length;
    list.push(val);
    map.set(val, id);
    return id;
  };

  // DistinctCount dictionaries per measure index
  const distinctDicts: (string[] | null)[] = measureSpecs.map((m) => (m.kind === "distinctCount" ? [] : null));
  const distinctMaps: (Map<string, number> | null)[] = measureSpecs.map((m) => (m.kind === "distinctCount" ? new Map() : null));
  const internDistinct = (mIdx: number, val: string): number => {
    const map = distinctMaps[mIdx];
    const dict = distinctDicts[mIdx];
    if (!map || !dict) return -1;
    const hit = map.get(val);
    if (hit !== undefined) return hit;
    const id = dict.length;
    dict.push(val);
    map.set(val, id);
    return id;
  };

  interface PendingEvent {
    day: string;
    dimRawIds: number[];
    /** Sparse entries `[measureIdx, numericValueOrDistinctId]` for measures present on this event slot. */
    values: [number, number][];
  }

  const events: PendingEvent[] = [];
  const daySet = new Set<string>();
  const memberProperties: MemberPropertiesMap = {};
  const hasTime = dateCols.length > 0;

  // Map dateColumn -> measure indices booked on that date column
  const dateMeasureIdx = new Map<string, number[]>();
  if (hasTime) {
    for (const d of dateCols) dateMeasureIdx.set(d.column, []);
    measureSpecs.forEach((m, idx) => {
      if (m.bookedBy) {
        const list = dateMeasureIdx.get(m.bookedBy);
        if (list) list.push(idx);
      }
    });
  }

  // Index non-time level by key for property recording
  const nonTimeIdxByKey = new Map<string, number>(nonTimeSpecs.map((s, i) => [s.levelKey, i]));

  // Pass 1: filter rows, intern dimensions, collect events & member properties
  for (const row of rows) {
    if (!rowBelongsToCube(def, row, teams)) continue;

    const dimRawIds: number[] = new Array<number>(nonTimeSpecs.length);
    for (let i = 0; i < nonTimeSpecs.length; i++) {
      const spec = nonTimeSpecs[i];
      if (!spec) continue;
      let val: string | null;
      if (spec.isTeam) {
        val = isEmpty(row[spec.sourceColumn]) ? null : String(row[spec.sourceColumn]).trim();
      } else {
        val = readText(row[spec.sourceColumn], spec.textPart);
      }
      dimRawIds[i] = internLevel(i, val ?? NONE_MEMBER_KEY);
    }

    if (propCols.length > 0) {
      for (const p of propCols) {
        if (!p.propertyOf || !p.key) continue;
        const targetDimIdx = nonTimeIdxByKey.get(p.propertyOf);
        if (targetDimIdx === undefined) continue;
        const targetRawId = dimRawIds[targetDimIdx];
        if (targetRawId === undefined) continue;
        const targetKey = rawKeysPerLevel[targetDimIdx]?.[targetRawId];
        if (!targetKey || targetKey === NONE_MEMBER_KEY) continue;
        const propVal = readText(row[p.column], p.textPart);
        if (propVal === null) continue;
        const byMember = memberProperties[p.propertyOf] ?? (memberProperties[p.propertyOf] = {});
        const bag = byMember[targetKey] ?? (byMember[targetKey] = {});
        if (!(p.key in bag)) bag[p.key] = propVal;
      }
    }

    if (!hasTime) {
      const vals: [number, number][] = [];
      for (let mIdx = 0; mIdx < measureSpecs.length; mIdx++) {
        const ms = measureSpecs[mIdx];
        if (!ms) continue;
        if (ms.kind === "rowCount") {
          vals.push([mIdx, 1]);
        } else if (ms.kind === "distinctCount" && ms.sourceColumn) {
          const text = readText(row[ms.sourceColumn], ms.textPart);
          if (text !== null) vals.push([mIdx, internDistinct(mIdx, text)]);
        } else if (ms.kind === "numeric" && ms.sourceColumn) {
          const num = readNumber(row[ms.sourceColumn], ms.scale);
          if (num !== null) vals.push([mIdx, num]);
        }
      }
      if (vals.length > 0) events.push({ day: "", dimRawIds, values: vals });
      continue;
    }

    for (const d of dateCols) {
      const day = readDay(row[d.column], d.dateFormat);
      if (!day) continue;
      daySet.add(day);
      const bookedIndices = dateMeasureIdx.get(d.column) ?? [];
      const vals: [number, number][] = [];
      for (const mIdx of bookedIndices) {
        const ms = measureSpecs[mIdx];
        if (!ms) continue;
        if (ms.kind === "dateCount") {
          vals.push([mIdx, 1]);
        } else if (ms.kind === "distinctCount" && ms.sourceColumn) {
          const text = readText(row[ms.sourceColumn], ms.textPart);
          if (text !== null) vals.push([mIdx, internDistinct(mIdx, text)]);
        } else if (ms.kind === "numeric" && ms.sourceColumn) {
          const num = readNumber(row[ms.sourceColumn], ms.scale);
          if (num !== null) vals.push([mIdx, num]);
        }
      }
      if (vals.length > 0) events.push({ day, dimRawIds, values: vals });
    }
  }

  // Chronological order for dated events (matches extractCubeData)
  if (hasTime && events.length > 1) {
    events.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  }

  const factCount = events.length;
  const uniqueDays = [...daySet].sort();
  const dayToId = new Map<string, number>(uniqueDays.map((d, i) => [d, i]));
  const rowDayIds = hasTime ? new Int32Array(factCount) : new Int32Array(0);
  if (hasTime) {
    for (let i = 0; i < factCount; i++) {
      const ev = events[i];
      if (!ev) continue;
      rowDayIds[i] = dayToId.get(ev.day) ?? 0;
    }
  }

  const levels = new Map<string, LevelColumn>();

  // Build canonical LevelColumn for each non-time level
  for (let lIdx = 0; lIdx < nonTimeSpecs.length; lIdx++) {
    const spec = nonTimeSpecs[lIdx];
    const rawKeys = rawKeysPerLevel[lIdx];
    if (!spec || !rawKeys) continue;
    // Track which raw IDs actually appear in emitted events, in event order
    const seenOrder: string[] = [];
    const seenSet = new Set<string>();
    for (let i = 0; i < factCount; i++) {
      const rid = events[i]?.dimRawIds[lIdx];
      if (rid === undefined) continue;
      const k = rawKeys[rid];
      if (k !== undefined && !seenSet.has(k)) {
        seenSet.add(k);
        seenOrder.push(k);
      }
    }
    // Canonical order: fixed schema members first, then remaining in data order, `(none)` last
    const canonical: string[] = [];
    const placed = new Set<string>();
    if (spec.fixedMembers) {
      for (const fm of spec.fixedMembers) {
        if (seenSet.has(fm) && fm !== NONE_MEMBER_KEY && !placed.has(fm)) {
          canonical.push(fm);
          placed.add(fm);
        }
      }
    }
    for (const k of seenOrder) {
      if (k !== NONE_MEMBER_KEY && !placed.has(k)) {
        canonical.push(k);
        placed.add(k);
      }
    }
    if (seenSet.has(NONE_MEMBER_KEY)) canonical.push(NONE_MEMBER_KEY);

    const canonIdByKey = new Map<string, number>(canonical.map((k, id) => [k, id]));
    const remap = new Int32Array(rawKeys.length);
    for (let r = 0; r < rawKeys.length; r++) {
      const k = rawKeys[r];
      remap[r] = k !== undefined ? (canonIdByKey.get(k) ?? 0) : 0;
    }
    const rowMemberIds = new Int32Array(factCount);
    for (let i = 0; i < factCount; i++) {
      const rid = events[i]?.dimRawIds[lIdx] ?? 0;
      rowMemberIds[i] = remap[rid] ?? 0;
    }
    levels.set(spec.levelKey, buildLevelColumn(spec.levelKey, spec.dimKey, canonical, spec.memberLabels, rowMemberIds));
  }

  // Build canonical LevelColumn for every Time level (computed once per uniqueDay)
  if (hasTime) {
    for (const timeLevel of TIME_LEVEL_KEYS) {
      const perDayValues: string[] = uniqueDays.map((d) => timeMemberAt(d, timeLevel));
      const seenOrder: string[] = [];
      const seenSet = new Set<string>();
      for (let i = 0; i < factCount; i++) {
        const did = rowDayIds[i] ?? 0;
        const val = perDayValues[did];
        if (val !== undefined && !seenSet.has(val)) {
          seenSet.add(val);
          seenOrder.push(val);
        }
      }
      const canonical =
        timeLevel === "Wochentag"
          ? WEEKDAY_MEMBERS.filter((w) => seenSet.has(w))
          : seenOrder;
      const canonIdByKey = new Map<string, number>(canonical.map((k, id) => [k, id]));
      const dayToCanonId = new Int32Array(uniqueDays.length);
      for (let d = 0; d < uniqueDays.length; d++) {
        const val = perDayValues[d];
        dayToCanonId[d] = val !== undefined ? (canonIdByKey.get(val) ?? 0) : 0;
      }
      const rowMemberIds = new Int32Array(factCount);
      for (let i = 0; i < factCount; i++) {
        const did = rowDayIds[i] ?? 0;
        rowMemberIds[i] = dayToCanonId[did] ?? 0;
      }
      levels.set(timeLevel, buildLevelColumn(timeLevel, "Time", canonical, undefined, rowMemberIds));
    }
  }

  // Build measure columns
  const measures = new Map<string, MeasureColumn>();
  const numArrays: (Float64Array | null)[] = measureSpecs.map((ms) => {
    if (ms.kind === "distinctCount") return null;
    const arr = new Float64Array(factCount);
    arr.fill(NaN);
    return arr;
  });
  const distArrays: (Int32Array | null)[] = measureSpecs.map((ms) => {
    if (ms.kind !== "distinctCount") return null;
    const arr = new Int32Array(factCount);
    arr.fill(-1);
    return arr;
  });

  for (let i = 0; i < factCount; i++) {
    const ev = events[i];
    if (!ev) continue;
    for (const [mIdx, v] of ev.values) {
      const na = numArrays[mIdx];
      if (na) {
        na[i] = v;
      } else {
        const da = distArrays[mIdx];
        if (da) da[i] = v;
      }
    }
  }

  for (let mIdx = 0; mIdx < measureSpecs.length; mIdx++) {
    const ms = measureSpecs[mIdx];
    if (!ms) continue;
    if (ms.kind === "distinctCount") {
      measures.set(ms.key, {
        kind: "distinctCount",
        key: ms.key,
        aggregate: "distinctCount",
        dict: distinctDicts[mIdx] ?? [],
        valueIds: distArrays[mIdx] ?? new Int32Array(0),
      });
    } else {
      measures.set(ms.key, {
        kind: "numeric",
        key: ms.key,
        aggregate: ms.aggregate === "distinctCount" ? "sum" : ms.aggregate,
        values: numArrays[mIdx] ?? new Float64Array(0),
      });
    }
  }

  // Build precomputed hierarchy trees for every logical dimension & hierarchy
  const hierarchies = new Map<string, HierarchyTree>();
  for (const ld of logicalDims) {
    for (const h of ld.hierarchies) {
      hierarchies.set(`${ld.key}:${h.key}`, buildHierarchyTree(ld.key, h, levels, factCount));
    }
  }

  return {
    cubeId: def.id,
    factCount,
    hasTime,
    uniqueDays,
    rowDayIds,
    days: uniqueDays,
    levels,
    hierarchies,
    measures,
    memberProperties,
  };
}

/** Type guard distinguishing a columnar `CubeIndex` from a legacy `CubeFact[]` array. */
export function isCubeIndex(src: CubeIndex | readonly CubeFact[]): src is CubeIndex {
  return !Array.isArray(src);
}

const factsIndexCache = new WeakMap<readonly CubeFact[], WeakMap<CubeDef, { len: number; index: CubeIndex }>>();

/**
 * Builds (or returns from a WeakMap cache) a columnar `CubeIndex` from a legacy
 * `CubeFact[]` array so callers with pre-extracted facts (scripts, MDX bridge,
 * hand-crafted tests) run through the exact same single v2 engine pipeline.
 *
 * Complexity: O(N * (L + M)) time and memory on cache miss; O(1) on cache hit.
 */
export function indexFromFacts(cube: CubeDef, facts: readonly CubeFact[]): CubeIndex {
  let byCube = factsIndexCache.get(facts);
  const hit = byCube?.get(cube);
  if (hit && hit.len === facts.length) return hit.index;

  const factCount = facts.length;
  if (factCount === 0) {
    const empty = emptyCubeIndex(cube.id);
    if (!byCube) {
      byCube = new WeakMap();
      factsIndexCache.set(facts, byCube);
    }
    byCube.set(cube, { len: 0, index: empty });
    return empty;
  }

  const logicalDims = cubeLogicalDimensions(cube);
  const levelToDimKey = new Map<string, string>();
  for (const ld of logicalDims) {
    for (const h of ld.hierarchies) {
      for (const l of h.levels) {
        if (!levelToDimKey.has(l.key)) levelToDimKey.set(l.key, ld.key);
      }
    }
  }

  const levels = new Map<string, LevelColumn>();

  // Build one LevelColumn per CubeDimension directly from `f.dims[d.key]`
  for (const d of cube.dimensions) {
    const seenOrder: string[] = [];
    const seenSet = new Set<string>();
    let hasNone = false;
    for (let fi = 0; fi < factCount; fi++) {
      const f = facts[fi];
      if (!f) continue;
      const v = f.dims[d.key];
      if (v === undefined) {
        hasNone = true;
      } else if (!seenSet.has(v)) {
        seenSet.add(v);
        seenOrder.push(v);
      }
    }
    const canonical: string[] = [];
    const placed = new Set<string>();
    if (d.members) {
      for (const fm of d.members) {
        if (seenSet.has(fm) && fm !== NONE_MEMBER_KEY && !placed.has(fm)) {
          canonical.push(fm);
          placed.add(fm);
        }
      }
    }
    for (const k of seenOrder) {
      if (k !== NONE_MEMBER_KEY && !placed.has(k)) {
        canonical.push(k);
        placed.add(k);
      }
    }
    if (hasNone || seenSet.has(NONE_MEMBER_KEY)) canonical.push(NONE_MEMBER_KEY);

    const canonIdByKey = new Map<string, number>(canonical.map((k, id) => [k, id]));
    const noneCanonId = canonIdByKey.get(NONE_MEMBER_KEY) ?? 0;
    const rowMemberIds = new Int32Array(factCount);
    for (let fi = 0; fi < factCount; fi++) {
      const f = facts[fi];
      const v = f ? f.dims[d.key] : undefined;
      rowMemberIds[fi] = v !== undefined ? (canonIdByKey.get(v) ?? noneCanonId) : noneCanonId;
    }
    levels.set(d.key, buildLevelColumn(d.key, levelToDimKey.get(d.key) ?? d.key, canonical, d.memberLabels, rowMemberIds));
  }

  // If `Tag` exists and parses cleanly to ISO days, derive `uniqueDays`, `rowDayIds`, and missing v2 time levels
  let hasTime = false;
  let daysSorted = true;
  let uniqueDays: string[] = [];
  let rowDayIds = new Int32Array(0);
  const tagCol = levels.get("Tag");
  if (tagCol && tagCol.keys.length > 0) {
    const parsedDays: (string | null)[] = new Array(factCount);
    let allValid = true;
    const daySet = new Set<string>();
    const tagCache = new Map<string, string | null>();
    for (let fi = 0; fi < factCount; fi++) {
      const f = facts[fi];
      const tagVal = f?.dims.Tag;
      if (!tagVal) {
        allValid = false;
        break;
      }
      let iso = tagCache.get(tagVal);
      if (iso === undefined) {
        iso = timeMemberRange("Tag", tagVal)?.from ?? null;
        tagCache.set(tagVal, iso);
      }
      if (!iso) {
        allValid = false;
        break;
      }
      parsedDays[fi] = iso;
      daySet.add(iso);
    }
    if (allValid && daySet.size > 0) {
      hasTime = true;
      uniqueDays = [...daySet].sort();
      const dayToId = new Map<string, number>(uniqueDays.map((d, i) => [d, i]));
      rowDayIds = new Int32Array(factCount);
      let prevId = -1;
      for (let fi = 0; fi < factCount; fi++) {
        const iso = parsedDays[fi];
        const did = iso ? (dayToId.get(iso) ?? 0) : 0;
        if (did < prevId) daysSorted = false;
        prevId = did;
        rowDayIds[fi] = did;
      }
      for (const timeLevel of TIME_LEVEL_KEYS) {
        if (levels.has(timeLevel)) continue;
        const perDay = uniqueDays.map((d) => timeMemberAt(d, timeLevel));
        const seenOrder: string[] = [];
        const seenSet = new Set<string>();
        for (let fi = 0; fi < factCount; fi++) {
          const did = rowDayIds[fi] ?? 0;
          const val = perDay[did];
          if (val !== undefined && !seenSet.has(val)) {
            seenSet.add(val);
            seenOrder.push(val);
          }
        }
        const canonical = timeLevel === "Wochentag" ? WEEKDAY_MEMBERS.filter((w) => seenSet.has(w)) : seenOrder;
        const canonIdByKey = new Map<string, number>(canonical.map((k, id) => [k, id]));
        const rowMemberIds = new Int32Array(factCount);
        for (let fi = 0; fi < factCount; fi++) {
          const did = rowDayIds[fi] ?? 0;
          const val = perDay[did];
          rowMemberIds[fi] = val !== undefined ? (canonIdByKey.get(val) ?? 0) : 0;
        }
        levels.set(timeLevel, buildLevelColumn(timeLevel, "Time", canonical, undefined, rowMemberIds));
      }
    }
  }

  // Build numeric measure columns for all base measures of `cube`
  const measures = new Map<string, MeasureColumn>();
  const numArrays = new Map<string, Float64Array>();
  for (const m of cube.measures) {
    if (m.calculated || m.aggregate === "distinctCount") continue;
    const arr = new Float64Array(factCount);
    arr.fill(NaN);
    numArrays.set(m.key, arr);
  }
  for (let fi = 0; fi < factCount; fi++) {
    const f = facts[fi];
    if (!f || !Number.isFinite(f.value)) continue;
    const arr = numArrays.get(f.measure);
    if (arr) arr[fi] = f.value;
  }
  for (const m of cube.measures) {
    const arr = numArrays.get(m.key);
    if (!arr) continue;
    measures.set(m.key, {
      kind: "numeric",
      key: m.key,
      aggregate: m.aggregate === "avg" || m.aggregate === "min" || m.aggregate === "max" ? m.aggregate : "sum",
      values: arr,
    });
  }

  // Precompute hierarchy trees
  const hierarchies = new Map<string, HierarchyTree>();
  for (const ld of logicalDims) {
    for (const h of ld.hierarchies) {
      hierarchies.set(`${ld.key}:${h.key}`, buildHierarchyTree(ld.key, h, levels, factCount));
    }
  }

  const index: CubeIndex = {
    cubeId: cube.id,
    factCount,
    hasTime,
    uniqueDays,
    rowDayIds,
    ...(hasTime && !daysSorted ? { daysSorted: false } : {}),
    days: uniqueDays,
    levels,
    hierarchies,
    measures,
    memberProperties: {},
  };

  if (!byCube) {
    byCube = new WeakMap();
    factsIndexCache.set(facts, byCube);
  }
  byCube.set(cube, { len: factCount, index });
  return index;
}
