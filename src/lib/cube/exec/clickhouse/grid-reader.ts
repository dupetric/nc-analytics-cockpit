/**
 * ClickHouse `GridReader` adapter behind the Grid Seam (Spec v2.0, Phase 1 + Phase 2).
 *
 * Translates bounded ClickHouse aggregation rows (main + distinct rollups + Phase 2
 * parallel auxiliary context/shift/calculatedMember queries) into the exact `GridReader`
 * contract consumed by `shapeResult` (`postprocess.ts`):
 *   - Canonical E4 member ordering (`fixedMembers` -> SQL order -> `__NONE__` last)
 *   - Exact weighted `avg` aggregation via `(sum, count)` pairs for row totals,
 *     column totals, grand total, and `"All others"`
 *   - Exact deduplicated `distinctCount` totals from ClickHouse `GROUPING SETS`
 *   - Full Phase 2 sandboxed expression evaluation:
 *       * `shift` / `prevPeriod` / `monthAgo*` / `yearAgo*` (including long-range
 *         multi-year shifts across filtered time windows via `shift:base` aux grid)
 *       * `cumulative` (memoized O(R) running sum) & `movingAvg` (rolling window)
 *       * `parent` (Time hierarchy `Tag->Monat->Quartal->Jahr` / `Tag->IsoWoche->IsoJahr`,
 *         non-Time multi-level parents, and `ALL` rollups)
 *       * `tuple` (arbitrary overrides + nested `tuple`/`shift`/`parent` combos)
 *       * Aggregate & formula `calculatedMembers` on rows, columns, and page filters
 *
 * PURE module: no `fs`, no `next/*`, importable from client, server and scripts.
 */

import { AXIS_SEP, type AxisMember, type AxisTuple } from "../../axes";
import { evalCalcExpr, exprSignature, type ExprEvalHooks, type ExprNode, type TupleOverride } from "../../expr";
import { evalMemberExpr, type CompiledCalculatedMembers } from "../../member-expr";
import type { CubeQueryV2 } from "../../query";
import {
  ALL_MEMBER_KEY,
  cubeMeasure,
  MEASURES_DIM,
  NONE_MEMBER_KEY,
  NONE_MEMBER_LABEL,
  type CubeDef,
} from "../../schema";
import {
  isTimeLevelKey,
  parentTimeLevel,
  parentTimeMemberKey,
  shiftTimeMember,
  shiftTimeMemberByUnit,
  type ShiftUnitLevel,
  type TimeLevelKey,
} from "../../time";
import {
  CubeQueryError,
  type GridAxes,
  type GridReader,
  type OthersEvalSpec,
  type RowMeasureScope,
  type TotalsEvalSpec,
} from "../types";
import {
  buildContextAuxId,
  type AuxQuerySpec,
  type ClickHousePlan,
  type CompiledAxisDim,
  type CompiledBaseMeasure,
  type CompiledCalcMemberAxisItem,
  type ContextOverrideKeyPart,
} from "./plan";

export type ClickHouseRow = Record<string, unknown>;

interface BaseMeasureCell {
  value: number | null;
  sum?: number;
  count?: number;
}

const CELL_SEP = "\u0002";

function toNumOrNull(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? (n === 0 ? 0 : n) : null;
}

function toStr(v: unknown): string {
  if (v === null || v === undefined) return NONE_MEMBER_KEY;
  const s = String(v);
  return s === "" ? NONE_MEMBER_KEY : s;
}

/** Sorts axis member tuples in canonical E4 order: fixedMembers -> SQL order -> `(none)` last. */
function compareMemberValues(
  dim: CompiledAxisDim,
  aKey: string,
  aOrd: number | string,
  bKey: string,
  bOrd: number | string,
): number {
  if (aKey === bKey) return 0;
  if (aKey === NONE_MEMBER_KEY) return 1;
  if (bKey === NONE_MEMBER_KEY) return -1;
  if (dim.fixedMembers && dim.fixedMembers.length > 0) {
    const ai = dim.fixedMembers.indexOf(aKey);
    const bi = dim.fixedMembers.indexOf(bKey);
    if (ai >= 0 && bi >= 0) return ai - bi;
    if (ai >= 0) return -1;
    if (bi >= 0) return 1;
  }
  if (typeof aOrd === "number" && typeof bOrd === "number") {
    if (aOrd !== bOrd) return aOrd - bOrd;
  } else {
    const cmp = String(aOrd).localeCompare(String(bOrd), "de", { numeric: true });
    if (cmp !== 0) return cmp;
  }
  return aKey.localeCompare(bKey, "de", { numeric: true });
}

function canonicalTimePath(level: string, hierarchy: string, key: string): string {
  if (!isTimeLevelKey(level)) return `${level}:${key}`;
  const segs: string[] = [`${level}:${key}`];
  let curLvl: TimeLevelKey = level;
  let curKey = key;
  for (let guard = 0; guard < 6; guard++) {
    const p = parentTimeMemberKey(curLvl, hierarchy, curKey);
    if (!p) break;
    segs.push(`${p.level}:${p.key}`);
    curLvl = p.level;
    curKey = p.key;
  }
  return segs.reverse().join("/");
}

function makeAxisMember(dim: CompiledAxisDim, key: string): AxisMember {
  if (key === ALL_MEMBER_KEY) {
    return {
      dim: dim.dim,
      hierarchy: dim.hierarchy,
      key: ALL_MEMBER_KEY,
      path: ALL_MEMBER_KEY,
      label: dim.allMemberLabel ?? dim.memberLabels[ALL_MEMBER_KEY] ?? `All ${dim.dim}`,
      level: ALL_MEMBER_KEY,
      depth: 0,
      expandable: true,
      expanded: Boolean(dim.includeAllParent),
      kind: "all",
    };
  }
  const isNone = key === NONE_MEMBER_KEY;
  const label = isNone ? NONE_MEMBER_LABEL : (dim.memberLabels[key] ?? key);
  const depth = dim.levelDepth ?? (dim.includeAllParent ? 1 : 0);
  const path =
    depth > 0 && dim.isTime
      ? canonicalTimePath(dim.level, dim.hierarchy, key)
      : `${dim.level}:${key}`;
  return {
    dim: dim.dim,
    hierarchy: dim.hierarchy,
    key,
    path,
    label,
    level: dim.level,
    depth,
    expandable: Boolean(dim.isExpandableLevel),
    expanded: false,
    kind: isNone ? "none" : "regular",
  };
}

function makeCalcAxisMember(item: CompiledCalcMemberAxisItem): AxisMember {
  return {
    dim: item.dim,
    hierarchy: item.hierarchy,
    key: item.key,
    path: `${item.level}:${item.key}`,
    label: item.label,
    level: item.level,
    depth: 0,
    expandable: false,
    expanded: false,
    kind: item.kind,
    ...(item.calcDecimals !== undefined ? { calcDecimals: item.calcDecimals } : {}),
    ...(item.calcUnit !== undefined ? { calcUnit: item.calcUnit } : {}),
  };
}

function makeMeasureMember(cube: CubeDef, mk: string): AxisMember {
  const m = cubeMeasure(cube, mk);
  return {
    dim: MEASURES_DIM,
    hierarchy: MEASURES_DIM,
    key: mk,
    path: `${MEASURES_DIM}:${mk}`,
    label: m?.label ?? mk,
    level: MEASURES_DIM,
    depth: 0,
    expandable: false,
    expanded: false,
    kind: "measure",
  };
}

interface DimTupleEntry {
  key: string;
  /** Unique lookup key in `cells` (path-based when multi-level `tree` expansion is active). */
  spatialKey?: string;
  /** Finest-level leaf keys covered by this entry (for zero-double-count totals on expanded trees). */
  treeLeafKeys?: readonly string[];
  keys: string[];
  ords: (number | string)[];
  members: AxisMember[];
  isSynthetic?: boolean;
  hasFormulaMember?: boolean;
  calcDecimals?: number;
  calcUnit?: string;
}

function compareDimTupleEntries(
  dims: readonly CompiledAxisDim[],
  a: DimTupleEntry,
  b: DimTupleEntry,
): number {
  for (let i = 0; i < dims.length; i++) {
    const d = dims[i]!;
    const cmp = compareMemberValues(d, a.keys[i]!, a.ords[i]!, b.keys[i]!, b.ords[i]!);
    if (cmp !== 0) return cmp;
  }
  return 0;
}

/** Merges multiple `BaseMeasureCell` slots according to the measure's aggregate function. */
function aggregateSlots(
  m: CompiledBaseMeasure,
  slots: readonly (BaseMeasureCell | undefined)[],
): number | null {
  if (m.aggregate === "distinctCount") {
    return null; // Non-additive — caller must supply exact GROUPING SETS rollup
  }
  if (m.aggregate === "avg") {
    let totalSum = 0;
    let totalCount = 0;
    for (const s of slots) {
      if (!s || !s.count) continue;
      totalSum += s.sum ?? 0;
      totalCount += s.count;
    }
    if (totalCount === 0) return null;
    const v = totalSum / totalCount;
    return v === 0 ? 0 : v;
  }
  if (m.aggregate === "sum") {
    let acc = 0;
    let any = false;
    for (const s of slots) {
      if (s && s.value !== null) {
        acc += s.value;
        any = true;
      }
    }
    if (!any) return null;
    return acc === 0 ? 0 : acc;
  }
  if (m.aggregate === "min") {
    let best = Infinity;
    let any = false;
    for (const s of slots) {
      if (s && s.value !== null) {
        if (s.value < best) best = s.value;
        any = true;
      }
    }
    if (!any) return null;
    return best === 0 ? 0 : best;
  }
  if (m.aggregate === "max") {
    let best = -Infinity;
    let any = false;
    for (const s of slots) {
      if (s && s.value !== null) {
        if (s.value > best) best = s.value;
        any = true;
      }
    }
    if (!any) return null;
    return best === 0 ? 0 : best;
  }
  return null;
}

interface IndexedAuxGrid {
  spec: AuxQuerySpec;
  cells: Map<string, Map<string, BaseMeasureCell>>;
}

interface FormulaBinding {
  dim: string;
  hierarchy: string;
  level: string;
  key: string;
  priority: "col" | "row" | "page";
}

interface EvalState {
  rowKeyByDim: ReadonlyMap<string, string>;
  colKeyByDim: ReadonlyMap<string, string>;
  /** Exact spatial cell lookup key when reading directly from `cells` (needed for path-keyed tree rows). */
  rowSpatialKey?: string;
  colSpatialKey?: string;
  overrides: readonly ContextOverrideKeyPart[];
  shiftedTime: boolean;
  formulaBindings: readonly FormulaBinding[];
  series?: { colKeyByDim: ReadonlyMap<string, string>; colTupleIdx: number; pos: number };
  /** When evaluating totals / row-totals / All others, holds the underlying spatial rows/cols to aggregate over. */
  aggregateRowKeys?: readonly ReadonlyMap<string, string>[];
  aggregateColKeys?: readonly ReadonlyMap<string, string>[];
  customLookupBase?: (mk: string) => number | null;
}

function mergeOverridePart(
  cur: readonly ContextOverrideKeyPart[],
  next: ContextOverrideKeyPart,
): ContextOverrideKeyPart[] {
  return [...cur.filter((o) => o.dim !== next.dim), next];
}

/**
 * Builds a `GridReader` over ClickHouse result rows matching `shapeResult`'s contract.
 */
export function createClickHouseGridReader(
  plan: ClickHousePlan,
  cube: CubeDef,
  query: CubeQueryV2,
  calc: ReadonlyMap<string, ExprNode>,
  mainRows: readonly ClickHouseRow[],
  distinctRollupRows: readonly ClickHouseRow[] = [],
  showEmptyRows: readonly ClickHouseRow[] = [],
  auxResults: ReadonlyMap<string, readonly ClickHouseRow[]> = new Map(),
  calcMembers: ReadonlyMap<string, CompiledCalculatedMembers> = new Map(),
): GridReader {
  const baseByKey = new Map<string, CompiledBaseMeasure>();
  for (const bm of plan.baseMeasures) baseByKey.set(bm.key, bm);

  const isSumBase = (mk: string): boolean => {
    const m = cubeMeasure(cube, mk);
    return Boolean(m && !m.calculated && (!m.aggregate || m.aggregate === "sum"));
  };
  const isSumBaseExpr = (node: ExprNode): boolean => node.type === "ref" && isSumBase(node.key);

  const extractSlotMap = (row: ClickHouseRow, measures: readonly CompiledBaseMeasure[]): Map<string, BaseMeasureCell> => {
    const slotMap = new Map<string, BaseMeasureCell>();
    for (const bm of measures) {
      const val = toNumOrNull(row[bm.alias]);
      const entry: BaseMeasureCell = { value: val };
      if (bm.sumAlias && bm.countAlias) {
        entry.sum = toNumOrNull(row[bm.sumAlias]) ?? 0;
        entry.count = toNumOrNull(row[bm.countAlias]) ?? 0;
      }
      slotMap.set(bm.key, entry);
    }
    return slotMap;
  };

  // ── 0. Index all Phase 2 auxiliary query results ──────────────────────────
  const auxGrids = new Map<string, IndexedAuxGrid>();
  for (const aux of plan.auxQueries) {
    const rows = auxResults.get(aux.id) ?? [];
    const map = new Map<string, Map<string, BaseMeasureCell>>();
    for (const row of rows) {
      const rKey = aux.rowDims.map((d) => (d.isAllOnly ? ALL_MEMBER_KEY : toStr(row[d.alias]))).join(AXIS_SEP);
      const cKey = aux.colDims.map((d) => (d.isAllOnly ? ALL_MEMBER_KEY : toStr(row[d.alias]))).join(AXIS_SEP);
      map.set(`${rKey}${CELL_SEP}${cKey}`, extractSlotMap(row, aux.baseMeasures));
    }
    auxGrids.set(aux.id, { spec: aux, cells: map });
  }

  // ── 1. Collect unique spatial row & column tuples + cell base values ──────
  const rowEntryMap = new Map<string, DimTupleEntry>();
  const colEntryMap = new Map<string, DimTupleEntry>();
  const cells = new Map<string, Map<string, BaseMeasureCell>>();
  // Parent lookup for non-Time multi-level dimensions (`dim -> childKey -> parentKey`)
  const parentKeyByDim = new Map<string, Map<string, string>>();

  const readOrd = (row: ClickHouseRow, dim: CompiledAxisDim): number | string => {
    const v = row[dim.orderAlias];
    if (v === null || v === undefined) return 0;
    if (dim.isTime || plan.unpivot) {
      const n = Number(v);
      return Number.isFinite(n) ? n : String(v);
    }
    return String(v);
  };

  const groupedRowDims = plan.rowDims.filter((d) => !d.isAllOnly);
  const groupedColDims = plan.colDims.filter((d) => !d.isAllOnly);
  const hasAnyGroupedDim = groupedRowDims.length > 0 || groupedColDims.length > 0;

  for (const row of mainRows) {
    if (!hasAnyGroupedDim && (plan.rowDims.length > 0 || plan.colDims.length > 0) && query.nonEmpty?.rows !== false) {
      const anyNonNull = plan.baseMeasures.some((bm) => toNumOrNull(row[bm.alias]) !== null);
      if (!anyNonNull) continue;
    }

    const rKeys = plan.rowDims.map((d) => (d.isAllOnly ? ALL_MEMBER_KEY : toStr(row[d.alias])));
    const rOrds = plan.rowDims.map((d) => (d.isAllOnly ? 0 : readOrd(row, d)));
    const rKey = rKeys.join(AXIS_SEP);

    const cKeys = plan.colDims.map((d) => (d.isAllOnly ? ALL_MEMBER_KEY : toStr(row[d.alias])));
    const cOrds = plan.colDims.map((d) => (d.isAllOnly ? 0 : readOrd(row, d)));
    const cKey = cKeys.join(AXIS_SEP);

    // Record parent keys for non-Time multi-level dims if selected
    for (let i = 0; i < plan.rowDims.length; i++) {
      const d = plan.rowDims[i]!;
      if (d.parentAlias && row[d.parentAlias] !== undefined) {
        let pm = parentKeyByDim.get(d.dim);
        if (!pm) {
          pm = new Map();
          parentKeyByDim.set(d.dim, pm);
        }
        pm.set(rKeys[i]!, toStr(row[d.parentAlias]));
      }
    }
    for (let i = 0; i < plan.colDims.length; i++) {
      const d = plan.colDims[i]!;
      if (d.parentAlias && row[d.parentAlias] !== undefined) {
        let pm = parentKeyByDim.get(d.dim);
        if (!pm) {
          pm = new Map();
          parentKeyByDim.set(d.dim, pm);
        }
        pm.set(cKeys[i]!, toStr(row[d.parentAlias]));
      }
    }

    if (plan.rowDims.length > 0 && !rowEntryMap.has(rKey)) {
      rowEntryMap.set(rKey, {
        key: rKey,
        keys: rKeys,
        ords: rOrds,
        members: plan.rowDims.map((d, i) => makeAxisMember(d, rKeys[i]!)),
      });
    }
    if (plan.colDims.length > 0 && !colEntryMap.has(cKey)) {
      colEntryMap.set(cKey, {
        key: cKey,
        keys: cKeys,
        ords: cOrds,
        members: plan.colDims.map((d, i) => makeAxisMember(d, cKeys[i]!)),
      });
    }

    cells.set(`${rKey}${CELL_SEP}${cKey}`, extractSlotMap(row, plan.baseMeasures));
  }

  // Merge `showEmpty` members for single-row-dim queries
  if (plan.showEmptyDim && plan.rowDims.length === 1) {
    const dim = plan.showEmptyDim;
    const spec = query.dimensions[dim.dim];
    const allowedMembers =
      spec?.mode === "members" && spec.members && !spec.members.some((m) => m.t === "all")
        ? new Set(spec.members.filter((m): m is { t: "m"; k: string } => m.t === "m").map((m) => m.k))
        : null;

    for (const r of showEmptyRows) {
      const k = toStr(r.k);
      if (allowedMembers && !allowedMembers.has(k)) continue;
      if (!rowEntryMap.has(k)) {
        const ordRaw = r.ord;
        const ord =
          dim.isTime || plan.unpivot
            ? Number.isFinite(Number(ordRaw))
              ? Number(ordRaw)
              : String(ordRaw ?? "")
            : String(ordRaw ?? k);
        rowEntryMap.set(k, {
          key: k,
          keys: [k],
          ords: [ord],
          members: [makeAxisMember(dim, k)],
        });
      }
    }
  }

  // Sort spatial row & col entries in canonical E4 order
  let sortedRowEntries = [...rowEntryMap.values()].sort((a, b) =>
    compareDimTupleEntries(plan.rowDims, a, b),
  );
  let sortedColEntries = [...colEntryMap.values()].sort((a, b) =>
    compareDimTupleEntries(plan.colDims, a, b),
  );

  // ── 1a. Multi-level hierarchy tree expansion (`spec.expanded` / `spec.expandAll`) ─
  const hasRowTree = plan.rowDims.some((d) => Boolean(d.tree));
  const hasColTree = plan.colDims.some((d) => Boolean(d.tree));
  if ((hasRowTree || hasColTree) && mainRows.length > 0) {
    interface TreeNode {
      key: string;
      path: string;
      label: string;
      level: string;
      depth: number;
      ord: number | string;
      children: TreeNode[];
      childMap: Map<string, TreeNode>;
      leafPaths: Set<string>;
    }

    const rowLeafPathOf = (row: ClickHouseRow, d: CompiledAxisDim): string => {
      if (d.isAllOnly) return ALL_MEMBER_KEY;
      if (!d.tree) return toStr(row[d.alias]);
      return d.tree.levels.map((tl) => `${tl.level}:${toStr(row[tl.alias])}`).join("/");
    };

    // Index raw finest-level cells by leaf-path composite keys
    const rawLeafCells = new Map<string, Map<string, BaseMeasureCell>>();
    const rawRowLeafSet = new Set<string>();
    const rawColLeafSet = new Set<string>();

    for (const row of mainRows) {
      const rLeaf = plan.rowDims.map((d) => rowLeafPathOf(row, d)).join(AXIS_SEP);
      const cLeaf = plan.colDims.map((d) => rowLeafPathOf(row, d)).join(AXIS_SEP);
      const slot = extractSlotMap(row, plan.baseMeasures);
      const pairKey = `${rLeaf}${CELL_SEP}${cLeaf}`;
      rawLeafCells.set(pairKey, slot);
      cells.set(pairKey, slot);
      rawRowLeafSet.add(rLeaf);
      rawColLeafSet.add(cLeaf);
    }

    interface ExpandedDimItem {
      key: string;
      spatialPart: string;
      member: AxisMember;
      leafParts: readonly string[];
      ord: number | string;
      treeDepth?: number;
      distinctAuxId?: string;
    }

    const expandSingleDim = (d: CompiledAxisDim): ExpandedDimItem[] => {
      if (!d.tree) {
        const seen = new Map<string, { key: string; ord: number | string }>();
        for (const row of mainRows) {
          const k = d.isAllOnly ? ALL_MEMBER_KEY : toStr(row[d.alias]);
          const o = d.isAllOnly ? 0 : readOrd(row, d);
          if (!seen.has(k)) seen.set(k, { key: k, ord: o });
        }
        return [...seen.values()]
          .sort((a, b) => compareMemberValues(d, a.key, a.ord, b.key, b.ord))
          .map((item) => ({
            key: item.key,
            spatialPart: item.key,
            member: makeAxisMember(d, item.key),
            leafParts: [item.key],
            ord: item.ord,
          }));
      }

      const tree = d.tree;
      const root: TreeNode = {
        key: ALL_MEMBER_KEY,
        path: ALL_MEMBER_KEY,
        label: tree.allMemberLabel,
        level: ALL_MEMBER_KEY,
        depth: 0,
        ord: -Infinity,
        children: [],
        childMap: new Map(),
        leafPaths: new Set(),
      };

      const readTreeOrd = (row: ClickHouseRow, orderAlias: string): number | string => {
        const v = row[orderAlias];
        if (v === null || v === undefined) return 0;
        if (d.isTime || plan.unpivot) {
          const n = Number(v);
          return Number.isFinite(n) ? n : String(v);
        }
        return String(v);
      };

      for (const row of mainRows) {
        const leafPath = rowLeafPathOf(row, d);
        root.leafPaths.add(leafPath);
        let cur = root;
        for (let li = 0; li < tree.levels.length; li++) {
          const tl = tree.levels[li]!;
          const k = toStr(row[tl.alias]);
          const ord = readTreeOrd(row, tl.orderAlias);
          const nodePath = li === 0 ? `${tl.level}:${k}` : `${cur.path}/${tl.level}:${k}`;
          let child = cur.childMap.get(k);
          if (!child) {
            const isNone = k === NONE_MEMBER_KEY;
            const lbl = isNone ? NONE_MEMBER_LABEL : (tl.memberLabels[k] ?? k);
            child = {
              key: k,
              path: nodePath,
              label: lbl,
              level: tl.level,
              depth: li + 1,
              ord,
              children: [],
              childMap: new Map(),
              leafPaths: new Set(),
            };
            cur.childMap.set(k, child);
            cur.children.push(child);
          } else if (typeof ord === "number" && typeof child.ord === "number" && ord < child.ord) {
            child.ord = ord;
          }
          child.leafPaths.add(leafPath);
          cur = child;
        }
      }

      // Sort every level's children canonically (fixedMembers -> SQL order -> `__NONE__` last)
      const sortNode = (node: TreeNode): void => {
        if (node.children.length === 0) return;
        const childLvl = tree.levels[node.depth];
        const synthDim: CompiledAxisDim = childLvl
          ? {
              ...d,
              level: childLvl.level,
              fixedMembers: childLvl.fixedMembers,
              memberLabels: childLvl.memberLabels,
            }
          : d;
        node.children.sort((a, b) => compareMemberValues(synthDim, a.key, a.ord, b.key, b.ord));
        for (const ch of node.children) sortNode(ch);
      };
      sortNode(root);

      const expandedSet = new Set(tree.expandedPaths);
      const hiddenSet = new Set(tree.hiddenParents);
      const out: ExpandedDimItem[] = [];
      const emitted = new Set<string>();

      const emitNode = (node: TreeNode): void => {
        const hasDeeperInHierarchy = node.depth < tree.totalLevels;
        const expandable = hasDeeperInHierarchy && (node.depth === 0 ? node.children.length > 0 : true);
        const isExpanded = (tree.expandAll && node.children.length > 0) || expandedSet.has(node.path);
        const isHidden = hiddenSet.has(node.path);
        if (!isHidden && !emitted.has(node.path)) {
          emitted.add(node.path);
          const isNone = node.key === NONE_MEMBER_KEY;
          const member: AxisMember = {
            dim: d.dim,
            hierarchy: d.hierarchy,
            key: node.key,
            path: node.path,
            label: node.label,
            level: node.level,
            depth: node.depth,
            expandable,
            expanded: isExpanded && node.children.length > 0,
            kind: node.key === ALL_MEMBER_KEY ? "all" : isNone ? "none" : "regular",
          };
          out.push({
            key: node.key,
            spatialPart: node.path,
            member,
            leafParts: [...node.leafPaths],
            ord: node.ord,
            treeDepth: node.depth,
            ...(tree.distinctAuxByDepth?.[node.depth] ? { distinctAuxId: tree.distinctAuxByDepth[node.depth] } : {}),
          });
        }
        if (isExpanded) {
          for (const ch of node.children) emitNode(ch);
        }
      };

      // Pick roots matching `axes.ts` (`startDepth === 0` -> root; `selectedRoots` -> matched nodes; else nodes at `startDepth`)
      if (tree.startDepth === 0) {
        emitNode(root);
      } else if (tree.selectedRoots && tree.selectedRoots.length > 0) {
        const allNodes: TreeNode[] = [];
        const collectAll = (n: TreeNode): void => {
          if (n.depth > 0) allNodes.push(n);
          for (const ch of n.children) collectAll(ch);
        };
        collectAll(root);
        for (const sr of tree.selectedRoots) {
          const matches = allNodes.filter((n) => n.key === sr.key && (!sr.level || n.level === sr.level));
          for (const m of matches) emitNode(m);
        }
      } else {
        const collectAtDepth = (n: TreeNode, target: number): void => {
          if (n.depth === target) {
            emitNode(n);
            return;
          }
          for (const ch of n.children) collectAtDepth(ch, target);
        };
        collectAtDepth(root, tree.startDepth);
      }

      return out;
    };

    const buildAxisEntriesFromExpanded = (
      dims: readonly CompiledAxisDim[],
      validLeafSet: ReadonlySet<string>,
    ): { entries: DimTupleEntry[]; itemsBySpatial: Map<string, ExpandedDimItem[]> } => {
      const itemsBySpatial = new Map<string, ExpandedDimItem[]>();
      if (dims.length === 0) return { entries: [], itemsBySpatial };
      const perDim = dims.map(expandSingleDim);
      if (perDim.some((l) => l.length === 0)) return { entries: [], itemsBySpatial };

      const entries: DimTupleEntry[] = [];
      const walk = (pos: number, acc: ExpandedDimItem[]): void => {
        if (pos === dims.length) {
          // Compute leaf combinations that exist in `validLeafSet`
          const leafCombos: string[] = [];
          const buildLeaves = (lPos: number, parts: string[]): void => {
            if (lPos === acc.length) {
              const lk = parts.join(AXIS_SEP);
              if (validLeafSet.has(lk)) leafCombos.push(lk);
              return;
            }
            for (const lp of acc[lPos]!.leafParts) {
              parts.push(lp);
              buildLeaves(lPos + 1, parts);
              parts.pop();
            }
          };
          buildLeaves(0, []);
          if (leafCombos.length === 0) return;

          const keys = acc.map((it) => it.key);
          const spatialKey = acc.map((it) => it.spatialPart).join(AXIS_SEP);
          entries.push({
            key: keys.join(AXIS_SEP),
            spatialKey,
            treeLeafKeys: leafCombos,
            keys,
            ords: acc.map((it) => it.ord),
            members: acc.map((it) => it.member),
          });
          itemsBySpatial.set(spatialKey, [...acc]);
          return;
        }
        for (const it of perDim[pos]!) {
          acc.push(it);
          walk(pos + 1, acc);
          acc.pop();
        }
      };
      walk(0, []);
      return { entries, itemsBySpatial };
    };

    const expandedRows = hasRowTree
      ? buildAxisEntriesFromExpanded(plan.rowDims, rawRowLeafSet)
      : {
          entries: sortedRowEntries.map((e) => ({ ...e, spatialKey: e.key, treeLeafKeys: [e.key] })),
          itemsBySpatial: new Map<string, ExpandedDimItem[]>(),
        };
    const expandedCols = hasColTree
      ? buildAxisEntriesFromExpanded(plan.colDims, rawColLeafSet)
      : {
          entries: sortedColEntries.map((e) => ({ ...e, spatialKey: e.key, treeLeafKeys: [e.key] })),
          itemsBySpatial: new Map<string, ExpandedDimItem[]>(),
        };

    sortedRowEntries = expandedRows.entries;
    sortedColEntries = expandedCols.entries;

    // Materialize exact aggregated cells for every emitted (row, col) pair
    const rowTargets: DimTupleEntry[] =
      sortedRowEntries.length > 0
        ? sortedRowEntries
        : [{ key: "", spatialKey: "", treeLeafKeys: [""], keys: [], ords: [], members: [] }];
    const colTargets: DimTupleEntry[] =
      sortedColEntries.length > 0
        ? sortedColEntries
        : [{ key: "", spatialKey: "", treeLeafKeys: [""], keys: [], ords: [], members: [] }];

    for (const re of rowTargets) {
      const rSp = re.spatialKey ?? re.key;
      const rLeaves = re.treeLeafKeys ?? [re.key];
      const rItems = expandedRows.itemsBySpatial.get(rSp);
      for (const ce of colTargets) {
        const cSp = ce.spatialKey ?? ce.key;
        const cLeaves = ce.treeLeafKeys ?? [ce.key];
        const cItems = expandedCols.itemsBySpatial.get(cSp);

        // Single-leaf exact match already sits in `rawLeafCells`
        if (rLeaves.length === 1 && cLeaves.length === 1) {
          const hit = rawLeafCells.get(`${rLeaves[0]!}${CELL_SEP}${cLeaves[0]!}`);
          if (hit) cells.set(`${rSp}${CELL_SEP}${cSp}`, hit);
          continue;
        }

        const pairSlots: Map<string, BaseMeasureCell>[] = [];
        for (const rl of rLeaves) {
          for (const cl of cLeaves) {
            const s = rawLeafCells.get(`${rl}${CELL_SEP}${cl}`);
            if (s) pairSlots.push(s);
          }
        }
        if (pairSlots.length === 0) continue;

        const aggMap = new Map<string, BaseMeasureCell>();
        for (const bm of plan.baseMeasures) {
          if (bm.aggregate === "distinctCount") {
            // Look up exact distinctCount from ancestor depth aux query if compiled
            let exactVal: number | null = null;
            const treeItem = rItems?.find((it) => it.distinctAuxId) ?? cItems?.find((it) => it.distinctAuxId);
            if (treeItem?.distinctAuxId) {
              const auxGrid = auxGrids.get(treeItem.distinctAuxId);
              if (auxGrid) {
                const arKey = plan.rowDims
                  .map((d, i) => (d.isAllOnly ? ALL_MEMBER_KEY : (re.keys[i] ?? ALL_MEMBER_KEY)))
                  .join(AXIS_SEP);
                const acKey = plan.colDims
                  .map((d, i) => (d.isAllOnly ? ALL_MEMBER_KEY : (ce.keys[i] ?? ALL_MEMBER_KEY)))
                  .join(AXIS_SEP);
                exactVal = auxGrid.cells.get(`${arKey}${CELL_SEP}${acKey}`)?.get(bm.key)?.value ?? null;
              }
            }
            aggMap.set(bm.key, { value: exactVal });
          } else if (bm.aggregate === "avg") {
            let sum = 0;
            let count = 0;
            for (const ps of pairSlots) {
              const cell = ps.get(bm.key);
              if (cell && cell.count) {
                sum += cell.sum ?? 0;
                count += cell.count;
              }
            }
            aggMap.set(bm.key, { value: count > 0 ? sum / count : null, sum, count });
          } else {
            aggMap.set(bm.key, {
              value: aggregateSlots(
                bm,
                pairSlots.map((ps) => ps.get(bm.key)),
              ),
            });
          }
        }
        cells.set(`${rSp}${CELL_SEP}${cSp}`, aggMap);
      }
    }
  }

  // ── 1b. Append Phase 2 calculated dimension members (calc_agg & calc_formula) ─
  const isV1 = query.compat === "v1";

  const appendCalcMembersToAxis = (
    axis: "rows" | "columns",
    dims: readonly CompiledAxisDim[],
    entries: DimTupleEntry[],
  ): void => {
    const items = plan.calcMemberAxisItems.filter((it) => it.axis === axis);
    if (items.length === 0 || dims.length === 0) return;

    // Single-dimension fast path (covers 99% of calculated member reports cleanly)
    if (dims.length === 1) {
      for (const item of items) {
        const isSynth = isV1 ? true : item.kind === "calc_formula";
        const cmMember = makeCalcAxisMember(item);
        entries.push({
          key: item.key,
          keys: [item.key],
          ords: [Infinity],
          members: [cmMember],
          isSynthetic: isSynth,
          hasFormulaMember: item.kind === "calc_formula",
          ...(item.calcDecimals !== undefined ? { calcDecimals: item.calcDecimals } : {}),
          ...(item.calcUnit !== undefined ? { calcUnit: item.calcUnit } : {}),
        });
      }
      return;
    }

    // Multi-dimension axis: combine each calculated member with existing sibling keys of other dims
    const distinctKeysPerDim: AxisMember[][] = dims.map((_, i) => {
      const seen = new Map<string, AxisMember>();
      for (const e of entries) {
        const mem = e.members[i];
        if (mem && !seen.has(mem.key)) seen.set(mem.key, mem);
      }
      return [...seen.values()];
    });

    for (const item of items) {
      const cmMember = makeCalcAxisMember(item);
      const isSynth = isV1 ? true : item.kind === "calc_formula";
      const lists: AxisMember[][] = dims.map((_, i) => (i === item.dimIdx ? [cmMember] : distinctKeysPerDim[i] ?? []));
      if (lists.some((l) => l.length === 0)) continue;

      const buildCombos = (idx: number, acc: AxisMember[]): void => {
        if (idx === lists.length) {
          const keys = acc.map((m) => m.key);
          const key = keys.join(AXIS_SEP);
          entries.push({
            key,
            keys,
            ords: keys.map(() => Infinity),
            members: [...acc],
            isSynthetic: isSynth,
            hasFormulaMember: acc.some((m) => m.kind === "calc_formula"),
            ...(item.calcDecimals !== undefined ? { calcDecimals: item.calcDecimals } : {}),
            ...(item.calcUnit !== undefined ? { calcUnit: item.calcUnit } : {}),
          });
          return;
        }
        for (const m of lists[idx]!) {
          acc.push(m);
          buildCombos(idx + 1, acc);
          acc.pop();
        }
      };
      buildCombos(0, []);
    }
  };

  appendCalcMembersToAxis("rows", plan.rowDims, sortedRowEntries);
  appendCalcMembersToAxis("columns", plan.colDims, sortedColEntries);

  // Materialize `calc_agg` cells directly from their exact ClickHouse auxiliary queries
  for (const item of plan.calcMemberAxisItems) {
    if (item.kind !== "calc_agg" || !item.aggAuxId) continue;
    const auxGrid = auxGrids.get(item.aggAuxId);
    if (!auxGrid) continue;
    for (const [auxCellKey, slotMap] of auxGrid.cells) {
      const sepIdx = auxCellKey.indexOf(CELL_SEP);
      const auxRKey = sepIdx >= 0 ? auxCellKey.slice(0, sepIdx) : auxCellKey;
      const auxCKey = sepIdx >= 0 ? auxCellKey.slice(sepIdx + 1) : "";

      let fullRKey = auxRKey;
      let fullCKey = auxCKey;
      if (item.axis === "rows") {
        const parts = auxRKey ? auxRKey.split(AXIS_SEP) : [];
        parts.splice(item.dimIdx, 0, item.key);
        fullRKey = parts.join(AXIS_SEP);
      } else {
        const parts = auxCKey ? auxCKey.split(AXIS_SEP) : [];
        parts.splice(item.dimIdx, 0, item.key);
        fullCKey = parts.join(AXIS_SEP);
      }
      cells.set(`${fullRKey}${CELL_SEP}${fullCKey}`, slotMap);
    }
  }

  // ── 2. Index exact `distinctCount` rollups from `GROUPING SETS` ───────────
  const distinctMeasures = plan.baseMeasures.filter((m) => m.aggregate === "distinctCount");
  const distinctGrand = new Map<string, number | null>();
  const distinctColTotal = new Map<string, number | null>();
  const distinctRowTotal = new Map<string, number | null>();

  if (distinctRollupRows.length > 0 && distinctMeasures.length > 0) {
    const rLen = groupedRowDims.length;
    const cLen = groupedColDims.length;
    const allLen = rLen + cLen;
    const grandMask = allLen === 0 ? 0 : (1 << allLen) - 1;
    const colTotalMask = cLen > 0 ? ((1 << rLen) - 1) << cLen : -1;
    const rowTotalMask = rLen > 0 && cLen > 0 ? (1 << cLen) - 1 : -1;

    for (const rr of distinctRollupRows) {
      const mask = Number(rr._grp_mask ?? 0);
      if (mask === grandMask) {
        for (const dm of distinctMeasures) {
          distinctGrand.set(dm.key, toNumOrNull(rr[dm.alias]));
        }
      } else if (mask === colTotalMask) {
        const cKey = plan.colDims
          .map((d) => (d.isAllOnly ? ALL_MEMBER_KEY : toStr(rr[d.alias])))
          .join(AXIS_SEP);
        for (const dm of distinctMeasures) {
          distinctColTotal.set(`${cKey}|${dm.key}`, toNumOrNull(rr[dm.alias]));
        }
      } else if (mask === rowTotalMask) {
        const rKey = plan.rowDims
          .map((d) => (d.isAllOnly ? ALL_MEMBER_KEY : toStr(rr[d.alias])))
          .join(AXIS_SEP);
        for (const dm of distinctMeasures) {
          distinctRowTotal.set(`${rKey}|${dm.key}`, toNumOrNull(rr[dm.alias]));
        }
      }
    }
  }

  // When a single row dim expanded `"__ALL__"` (`includeAllParent`), prepend the `"All <Dim>"`
  // parent row (depth 0) and materialize its rolled-up cells across child rows.
  const hasExpandedAllParentRow =
    plan.rowDims.length === 1 && Boolean(plan.rowDims[0]?.includeAllParent) && sortedRowEntries.length > 0;
  if (hasExpandedAllParentRow) {
    const rowDim = plan.rowDims[0]!;
    const childRowKeys = sortedRowEntries.filter((e) => !e.isSynthetic).map((e) => e.key);
    const colKeysForParent = sortedColEntries.length > 0 ? sortedColEntries.map((e) => e.key) : [""];
    for (const ck of colKeysForParent) {
      const parentSlot = new Map<string, BaseMeasureCell>();
      for (const bm of plan.baseMeasures) {
        if (bm.aggregate === "distinctCount") {
          const val =
            groupedColDims.length === 0
              ? (distinctGrand.get(bm.key) ?? null)
              : (distinctColTotal.get(`${ck}|${bm.key}`) ?? null);
          parentSlot.set(bm.key, { value: val });
        } else if (bm.aggregate === "avg") {
          let sum = 0;
          let count = 0;
          for (const rk of childRowKeys) {
            const s = cells.get(`${rk}${CELL_SEP}${ck}`)?.get(bm.key);
            if (s && s.count) {
              sum += s.sum ?? 0;
              count += s.count;
            }
          }
          parentSlot.set(bm.key, { value: count > 0 ? sum / count : null, sum, count });
        } else {
          const slots = childRowKeys.map((rk) => cells.get(`${rk}${CELL_SEP}${ck}`)?.get(bm.key));
          parentSlot.set(bm.key, { value: aggregateSlots(bm, slots) });
        }
      }
      cells.set(`${ALL_MEMBER_KEY}${CELL_SEP}${ck}`, parentSlot);
    }
    sortedRowEntries.unshift({
      key: ALL_MEMBER_KEY,
      keys: [ALL_MEMBER_KEY],
      ords: [-Infinity],
      members: [makeAxisMember(rowDim, ALL_MEMBER_KEY)],
    });
  }

  // Build final `rowTuples` and `colTuples` placing `Measures` on its axis
  const buildAxisTuples = (
    axisEntries: readonly { dim: string }[],
    spatialEntries: readonly DimTupleEntry[],
    includeMeasures: boolean,
  ): { tuples: AxisTuple[]; spatialKeys: string[]; treeLeafKeys: (readonly string[] | undefined)[] } => {
    const measurePos = includeMeasures ? axisEntries.findIndex((e) => e.dim === MEASURES_DIM) : -1;
    const baseSpatial: DimTupleEntry[] =
      spatialEntries.length > 0
        ? [...spatialEntries]
        : axisEntries.every((e) => e.dim === MEASURES_DIM) || axisEntries.length === 0
          ? [{ key: "", keys: [], ords: [], members: [] }]
          : [];

    if (!includeMeasures || measurePos < 0) {
      return {
        tuples: baseSpatial.map((sp) => ({
          key: sp.key,
          members: sp.members,
          isSynthetic: Boolean(sp.isSynthetic),
          hasFormulaMember: Boolean(sp.hasFormulaMember),
          ...(sp.calcDecimals !== undefined ? { calcDecimals: sp.calcDecimals } : {}),
          ...(sp.calcUnit !== undefined ? { calcUnit: sp.calcUnit } : {}),
        })),
        spatialKeys: baseSpatial.map((sp) => sp.spatialKey ?? sp.key),
        treeLeafKeys: baseSpatial.map((sp) => sp.treeLeafKeys),
      };
    }

    const tuples: AxisTuple[] = [];
    const spatialKeys: string[] = [];
    const treeLeafKeys: (readonly string[] | undefined)[] = [];
    for (const sp of baseSpatial) {
      for (const mk of plan.activeMeasures) {
        const mm = makeMeasureMember(cube, mk);
        const members = [...sp.members];
        members.splice(measurePos, 0, mm);
        tuples.push({
          key: members.map((m) => m.key).join(AXIS_SEP),
          members,
          isSynthetic: Boolean(sp.isSynthetic),
          hasFormulaMember: Boolean(sp.hasFormulaMember),
          ...(sp.calcDecimals !== undefined ? { calcDecimals: sp.calcDecimals } : {}),
          ...(sp.calcUnit !== undefined ? { calcUnit: sp.calcUnit } : {}),
        });
        spatialKeys.push(sp.spatialKey ?? sp.key);
        treeLeafKeys.push(sp.treeLeafKeys);
      }
    }
    return { tuples, spatialKeys, treeLeafKeys };
  };

  const builtRows = buildAxisTuples(query.rows, sortedRowEntries, plan.measuresAxis === "rows");
  const builtCols = buildAxisTuples(query.columns, sortedColEntries, plan.measuresAxis === "columns");
  const rowTuples = builtRows.tuples;
  const colTuples = builtCols.tuples;
  const allRegularColTuples = colTuples.filter((t) => !t.isSynthetic);

  // Precompute spatial keys & dim->key maps per rowTuple / colTuple
  const rowSpatialKeys = builtRows.spatialKeys;
  const colSpatialKeys = builtCols.spatialKeys;
  const rowTreeLeafKeys = builtRows.treeLeafKeys;
  const colTreeLeafKeys = builtCols.treeLeafKeys;

  const dimMapOfTuple = (t: AxisTuple | undefined): Map<string, string> => {
    const m = new Map<string, string>();
    if (!t) return m;
    for (const mem of t.members) {
      if (mem.kind !== "measure") m.set(mem.dim, mem.key);
    }
    return m;
  };
  const rowDimMaps = rowTuples.map(dimMapOfTuple);
  const colDimMaps = colTuples.map(dimMapOfTuple);

  // Collect formula member bindings from a row/col tuple + pageFormulas (priority: col -> row -> page)
  const formulaBindingsOf = (rt: AxisTuple | undefined, ct: AxisTuple | undefined): FormulaBinding[] => {
    const out: FormulaBinding[] = [];
    if (ct) {
      for (const m of ct.members) {
        if (m.kind === "calc_formula") {
          out.push({ dim: m.dim, hierarchy: m.hierarchy, level: m.level, key: m.key, priority: "col" });
        }
      }
    }
    if (rt) {
      for (const m of rt.members) {
        if (m.kind === "calc_formula") {
          out.push({ dim: m.dim, hierarchy: m.hierarchy, level: m.level, key: m.key, priority: "row" });
        }
      }
    }
    for (const pf of plan.pageFormulas) {
      out.push({ dim: pf.dim, hierarchy: pf.hierarchy, level: pf.level, key: pf.key, priority: "page" });
    }
    return out;
  };

  // Map `calc_agg` items so totals deduplicate overlapping leaf members (matching `unionTupleMask` in `postprocess.ts`)
  const calcAggMembers = new Map<string, readonly string[]>();
  for (const cm of query.calculatedMembers ?? []) {
    if ("members" in cm && Array.isArray(cm.members) && cm.members.length > 0) {
      calcAggMembers.set(`${cm.dim}\u0000${cm.key}`, cm.members);
    }
  }

  /**
   * Deduplicates axis spatial keys for totals/others aggregation so `calc_agg` rows/columns
   * whose leaf members are already present in `entryMap` are expanded to those leaf keys
   * (avoiding double-counting), while standalone `calc_agg` items stay intact.
   */
  const dedupeAxisTuples = (
    indices: readonly number[],
    tuples: readonly AxisTuple[],
    spatialKeys: readonly string[],
    dimMaps: readonly ReadonlyMap<string, string>[],
    entryMap: ReadonlyMap<string, DimTupleEntry>,
    treeLeafKeysList: readonly (readonly string[] | undefined)[],
  ): { keys: string[]; dimMaps: ReadonlyMap<string, string>[] } => {
    const seen = new Set<string>();
    const keys: string[] = [];
    const maps: ReadonlyMap<string, string>[] = [];

    const addEntry = (k: string, dm: ReadonlyMap<string, string>): void => {
      if (seen.has(k)) return;
      seen.add(k);
      keys.push(k);
      maps.push(dm);
    };

    for (const idx of indices) {
      const t = tuples[idx];
      const k = spatialKeys[idx];
      const dm = dimMaps[idx];
      if (!t || k === undefined || !dm) continue;
      if (t.hasFormulaMember) continue;

      const leafList = treeLeafKeysList[idx];
      if (leafList && leafList.length > 0) {
        for (const lk of leafList) addEntry(lk, dm);
        continue;
      }

      const nonM = t.members.filter((m) => m.kind !== "measure");
      const hasAgg = nonM.some((m) => m.kind === "calc_agg");
      if (!hasAgg) {
        addEntry(k, dm);
        continue;
      }

      // Expand any `calc_agg` member into its underlying leaf members if those leaf tuples exist in `entryMap`
      const choicesPerPos: string[][] = nonM.map((m) => {
        if (m.kind === "calc_agg") {
          const leafList = calcAggMembers.get(`${m.dim}\u0000${m.key}`);
          if (leafList && leafList.length > 0) return [...leafList];
        }
        return [m.key];
      });

      const expanded: { key: string; map: Map<string, string> }[] = [];
      let allExpandedExist = true;
      const walk = (pos: number, accKeys: string[], accMap: Map<string, string>): void => {
        if (pos === choicesPerPos.length) {
          const ek = accKeys.join(AXIS_SEP);
          if (!entryMap.has(ek)) allExpandedExist = false;
          expanded.push({ key: ek, map: new Map(accMap) });
          return;
        }
        const dim = nonM[pos]!.dim;
        for (const ck of choicesPerPos[pos]!) {
          accKeys.push(ck);
          accMap.set(dim, ck);
          walk(pos + 1, accKeys, accMap);
          accKeys.pop();
        }
      };
      walk(0, [], new Map());

      if (allExpandedExist && expanded.length > 0) {
        for (const e of expanded) addEntry(e.key, e.map);
      } else {
        addEntry(k, dm);
      }
    }

    return { keys, dimMaps: maps };
  };

  // Unique spatial keys for visible/all columns
  const allRegularColIndices: number[] = [];
  for (let i = 0; i < colTuples.length; i++) {
    if (!colTuples[i]?.isSynthetic) allRegularColIndices.push(i);
  }
  const allRegularColsDeduped = dedupeAxisTuples(
    allRegularColIndices,
    colTuples,
    colSpatialKeys,
    colDimMaps,
    colEntryMap,
    colTreeLeafKeys,
  );
  const allUniqueColKeys = allRegularColsDeduped.keys;
  const allUniqueColDimMaps: ReadonlyMap<string, string>[] =
    allRegularColsDeduped.dimMaps.length > 0 ? allRegularColsDeduped.dimMaps : [new Map()];

  const uniqueColKeysFor = (colTupleIndices: readonly number[]): string[] =>
    dedupeAxisTuples(colTupleIndices, colTuples, colSpatialKeys, colDimMaps, colEntryMap, colTreeLeafKeys).keys;

  const uniqueColDimMapsFor = (colTupleIndices: readonly number[]): ReadonlyMap<string, string>[] =>
    dedupeAxisTuples(colTupleIndices, colTuples, colSpatialKeys, colDimMaps, colEntryMap, colTreeLeafKeys).dimMaps;

  const uniqueRowKeysFor = (rowIndices: readonly number[]): string[] =>
    dedupeAxisTuples(rowIndices, rowTuples, rowSpatialKeys, rowDimMaps, rowEntryMap, rowTreeLeafKeys).keys;

  const uniqueRowDimMapsFor = (rowIndices: readonly number[]): ReadonlyMap<string, string>[] =>
    dedupeAxisTuples(rowIndices, rowTuples, rowSpatialKeys, rowDimMaps, rowEntryMap, rowTreeLeafKeys).dimMaps;

  const lookupCellBase = (rKey: string, cKey: string, mk: string): number | null => {
    return cells.get(`${rKey}${CELL_SEP}${cKey}`)?.get(mk)?.value ?? null;
  };

  /** Looks up a base measure in an `IndexedAuxGrid` for either a single point or an aggregate total slice. */
  const lookupInAuxGrid = (
    auxGrid: IndexedAuxGrid | undefined,
    state: EvalState,
    mk: string,
  ): number | null => {
    if (!auxGrid) return null;
    const bm = baseByKey.get(mk);
    if (!bm) return null;

    const rMaps = state.aggregateRowKeys ?? [state.rowKeyByDim];
    const cMaps = state.aggregateColKeys ?? [state.colKeyByDim];

    if (rMaps.length === 1 && cMaps.length === 1) {
      const rm = rMaps[0]!;
      const cm = cMaps[0]!;
      const rKey = auxGrid.spec.rowDims.map((d) => (d.isAllOnly ? ALL_MEMBER_KEY : (rm.get(d.dim) ?? ""))).join(AXIS_SEP);
      const cKey = auxGrid.spec.colDims.map((d) => (d.isAllOnly ? ALL_MEMBER_KEY : (cm.get(d.dim) ?? ""))).join(AXIS_SEP);
      return auxGrid.cells.get(`${rKey}${CELL_SEP}${cKey}`)?.get(mk)?.value ?? null;
    }

    // Aggregate across unique projected `(rKey, cKey)` pairs in this aux grid
    const seenKeys = new Set<string>();
    const slots: (BaseMeasureCell | undefined)[] = [];
    for (const rm of rMaps) {
      const rKey = auxGrid.spec.rowDims.map((d) => (d.isAllOnly ? ALL_MEMBER_KEY : (rm.get(d.dim) ?? ""))).join(AXIS_SEP);
      for (const cm of cMaps) {
        const cKey = auxGrid.spec.colDims.map((d) => (d.isAllOnly ? ALL_MEMBER_KEY : (cm.get(d.dim) ?? ""))).join(AXIS_SEP);
        const ck = `${rKey}${CELL_SEP}${cKey}`;
        if (seenKeys.has(ck)) continue;
        seenKeys.add(ck);
        slots.push(auxGrid.cells.get(ck)?.get(mk));
      }
    }
    if (slots.length === 1) return slots[0]?.value ?? null;
    return aggregateSlots(bm, slots);
  };

  /** Resolves a base measure in any `EvalState` (main grid, shift aux grid, or context aux grid). */
  const resolveBaseMeasureInState = (state: EvalState, mk: string): number | null => {
    if (state.overrides.length === 0) {
      if (state.shiftedTime && plan.shiftAuxId) {
        return lookupInAuxGrid(auxGrids.get(plan.shiftAuxId), state, mk);
      }
      if (state.customLookupBase && !state.shiftedTime) {
        return state.customLookupBase(mk);
      }
      if (!state.shiftedTime && state.rowSpatialKey !== undefined && state.colSpatialKey !== undefined) {
        return lookupCellBase(state.rowSpatialKey, state.colSpatialKey, mk);
      }
      const rKey = plan.rowDims.map((d) => (d.isAllOnly ? ALL_MEMBER_KEY : (state.rowKeyByDim.get(d.dim) ?? ""))).join(AXIS_SEP);
      const cKey = plan.colDims.map((d) => (d.isAllOnly ? ALL_MEMBER_KEY : (state.colKeyByDim.get(d.dim) ?? ""))).join(AXIS_SEP);
      return lookupCellBase(rKey, cKey, mk);
    }

    const auxId = buildContextAuxId(state.overrides, Boolean(state.shiftedTime && plan.shiftAuxId));
    return lookupInAuxGrid(auxGrids.get(auxId), state, mk);
  };

  // Memoization cache for `cumulative(...)` so running sums stay O(R) instead of O(R²)
  const cumMemo = new Map<string, number | null>();

  /** Full Phase 2 recursive expression & formula-member evaluator. */
  const evalExprNodeIn = (
    node: ExprNode,
    state: EvalState,
    outerRaw: boolean,
    visiting: Set<string>,
  ): number | null => {
    interface Frame {
      sawNonNull: boolean;
      coercedNullSum: boolean;
    }
    const frames: Frame[] = [{ sawNonNull: false, coercedNullSum: false }];
    const top = (): Frame => frames[frames.length - 1]!;

    const hooks: ExprEvalHooks = {
      inCondition: <T,>(fn: () => T): T => {
        frames.push({ sawNonNull: false, coercedNullSum: false });
        try {
          return fn();
        } finally {
          frames.pop();
        }
      },

      evalShift: (subExpr: ExprNode, unit: ShiftUnitLevel | undefined, offset: number): number | null => {
        // Check active Time dim on rows first, then columns
        const rowTimeDim = plan.rowDims.find((d) => d.isTime);
        const colTimeDim = !rowTimeDim ? plan.colDims.find((d) => d.isTime) : undefined;
        const timeDim = rowTimeDim ?? colTimeDim;
        if (!timeDim) return null;

        const curKey = rowTimeDim
          ? state.rowKeyByDim.get(timeDim.dim)
          : state.colKeyByDim.get(timeDim.dim);
        if (!curKey || curKey === ALL_MEMBER_KEY || curKey === NONE_MEMBER_KEY) return null;

        const shiftedKey =
          unit === undefined
            ? shiftTimeMember(timeDim.level, curKey, offset)
            : shiftTimeMemberByUnit(timeDim.level, curKey, unit, offset);
        if (!shiftedKey) return null;

        const nextRowMap = new Map(state.rowKeyByDim);
        const nextColMap = new Map(state.colKeyByDim);
        if (rowTimeDim) nextRowMap.set(timeDim.dim, shiftedKey);
        else nextColMap.set(timeDim.dim, shiftedKey);

        const nextState: EvalState = {
          ...state,
          rowKeyByDim: nextRowMap,
          colKeyByDim: nextColMap,
          shiftedTime: true,
          aggregateRowKeys: undefined,
          aggregateColKeys: undefined,
          customLookupBase: undefined,
        };
        const r =
          subExpr.type === "ref"
            ? evalMeasureInState(nextState, subExpr.key, visiting)
            : evalExprNodeIn(subExpr, nextState, false, visiting);
        if (r !== null) top().sawNonNull = true;
        return r;
      },

      evalParent: (subExpr: ExprNode, targetDim: string, raw: boolean): number | null => {
        const rowDim = plan.rowDims.find((d) => d.dim === targetDim);
        const colDim = !rowDim ? plan.colDims.find((d) => d.dim === targetDim) : undefined;
        const axisDim = rowDim ?? colDim;

        const nextRowMap = new Map(state.rowKeyByDim);
        const nextColMap = new Map(state.colKeyByDim);
        let overridePart: ContextOverrideKeyPart = { dim: targetDim, kind: "all" };

        if (axisDim && !axisDim.isAllOnly) {
          const curKey = rowDim ? state.rowKeyByDim.get(targetDim) : state.colKeyByDim.get(targetDim);
          if (!curKey) {
            // Totals / Others aggregate state where `targetDim` spans multiple members (not a single member):
            // evaluate `subExpr` directly in the current aggregate state (matching `eval-cell.ts`).
            const r =
              subExpr.type === "ref"
                ? evalMeasureInState(state, subExpr.key, visiting)
                : evalExprNodeIn(subExpr, state, raw, visiting);
            if (r !== null) {
              top().sawNonNull = true;
              return r;
            }
            if (!raw && isSumBaseExpr(subExpr)) {
              top().coercedNullSum = true;
              return 0;
            }
            return null;
          }
          if (curKey !== ALL_MEMBER_KEY) {
            if (axisDim.isTime && isTimeLevelKey(axisDim.level)) {
              const pInfo = parentTimeMemberKey(axisDim.level as TimeLevelKey, axisDim.hierarchy, curKey);
              const pLvl = parentTimeLevel(axisDim.level as TimeLevelKey, axisDim.hierarchy);
              if (pInfo && pLvl) {
                overridePart = { dim: targetDim, kind: "parentLevel", level: pLvl };
                if (rowDim) nextRowMap.set(targetDim, pInfo.key);
                else nextColMap.set(targetDim, pInfo.key);
              }
            } else if (axisDim.parentLevel) {
              const pKey = parentKeyByDim.get(targetDim)?.get(curKey);
              if (pKey) {
                overridePart = { dim: targetDim, kind: "parentLevel", level: axisDim.parentLevel };
                if (rowDim) nextRowMap.set(targetDim, pKey);
                else nextColMap.set(targetDim, pKey);
              }
            }
          }
        }

        const nextState: EvalState = {
          ...state,
          rowKeyByDim: nextRowMap,
          colKeyByDim: nextColMap,
          overrides: mergeOverridePart(state.overrides, overridePart),
          formulaBindings: state.formulaBindings.filter((fb) => fb.dim !== targetDim),
          customLookupBase: undefined,
        };
        const r =
          subExpr.type === "ref"
            ? evalMeasureInState(nextState, subExpr.key, visiting)
            : evalExprNodeIn(subExpr, nextState, raw, visiting);
        if (r !== null) {
          top().sawNonNull = true;
          return r;
        }
        if (!raw && isSumBaseExpr(subExpr)) {
          top().coercedNullSum = true;
          return 0;
        }
        return null;
      },

      evalTuple: (subExpr: ExprNode, overrides: readonly TupleOverride[], raw: boolean): number | null => {
        let nextOverrides = [...state.overrides];
        let nextFormulas = [...state.formulaBindings];

        for (const ov of overrides) {
          nextFormulas = nextFormulas.filter((fb) => fb.dim !== ov.dim);
          if (ov.all) {
            nextOverrides = mergeOverridePart(nextOverrides, { dim: ov.dim, kind: "all" });
          } else if (ov.member !== undefined) {
            const cm = calcMembers.get(ov.dim);
            if (cm?.exprs.has(ov.member)) {
              nextOverrides = nextOverrides.filter((o) => o.dim !== ov.dim);
              nextFormulas.push({
                dim: ov.dim,
                hierarchy: ov.hierarchy ?? "default",
                level: ov.level ?? ov.dim,
                key: ov.member,
                priority: "row",
              });
            } else {
              nextOverrides = mergeOverridePart(nextOverrides, {
                dim: ov.dim,
                kind: "member",
                ...(ov.level ? { level: ov.level } : {}),
                member: ov.member,
              });
            }
          }
        }

        const nextState: EvalState = {
          ...state,
          overrides: nextOverrides,
          formulaBindings: nextFormulas,
          customLookupBase: undefined,
        };
        const r =
          subExpr.type === "ref"
            ? evalMeasureInState(nextState, subExpr.key, visiting)
            : evalExprNodeIn(subExpr, nextState, raw, visiting);
        if (r !== null) {
          top().sawNonNull = true;
          return r;
        }
        if (!raw && isSumBaseExpr(subExpr)) {
          top().coercedNullSum = true;
          return 0;
        }
        return null;
      },

      evalCumulative: (subExpr: ExprNode, raw: boolean): number | null => {
        const s = state.series;
        if (!s) return null;
        const sig = exprSignature(subExpr);
        const ovId = buildContextAuxId(state.overrides, state.shiftedTime);
        const fbId = state.formulaBindings.map((f) => `${f.dim}:${f.key}`).join(",");

        const evalAt = (pos: number): number | null => {
          const mk = `${s.colTupleIdx}|${ovId}|${fbId}|${sig}|${pos}`;
          if (cumMemo.has(mk)) return cumMemo.get(mk) ?? null;
          const prev = pos > 0 ? evalAt(pos - 1) : null;
          const rt = rowTuples[pos];
          const ct = colTuples[s.colTupleIdx];
          const stepState: EvalState = {
            ...state,
            rowKeyByDim: rowDimMaps[pos] ?? new Map(),
            colKeyByDim: s.colKeyByDim,
            rowSpatialKey: rowSpatialKeys[pos] ?? "",
            colSpatialKey: colSpatialKeys[s.colTupleIdx] ?? "",
            formulaBindings: [
              ...formulaBindingsOf(rt, ct).filter(
                (fb) => !state.overrides.some((o) => o.dim === fb.dim),
              ),
            ],
            series: { ...s, pos },
            aggregateRowKeys: undefined,
            aggregateColKeys: undefined,
            customLookupBase: undefined,
          };
          const curVal =
            subExpr.type === "ref"
              ? evalMeasureInState(stepState, subExpr.key, visiting)
              : evalExprNodeIn(subExpr, stepState, false, visiting);
          const out = curVal === null ? prev : (prev ?? 0) + curVal;
          cumMemo.set(mk, out);
          return out;
        };

        const r = evalAt(s.pos);
        if (r !== null) {
          top().sawNonNull = true;
          return r;
        }
        if (!raw && isSumBaseExpr(subExpr)) {
          top().coercedNullSum = true;
          return 0;
        }
        return null;
      },

      evalMovingAvg: (subExpr: ExprNode, windowSize: number): number | null => {
        const s = state.series;
        if (!s) return null;
        const start = Math.max(0, s.pos - windowSize + 1);
        let sum = 0;
        let count = 0;
        for (let p = start; p <= s.pos; p++) {
          const rt = rowTuples[p];
          const ct = colTuples[s.colTupleIdx];
          const stepState: EvalState = {
            ...state,
            rowKeyByDim: rowDimMaps[p] ?? new Map(),
            colKeyByDim: s.colKeyByDim,
            rowSpatialKey: rowSpatialKeys[p] ?? "",
            colSpatialKey: colSpatialKeys[s.colTupleIdx] ?? "",
            formulaBindings: [
              ...formulaBindingsOf(rt, ct).filter(
                (fb) => !state.overrides.some((o) => o.dim === fb.dim),
              ),
            ],
            series: { ...s, pos: p },
            aggregateRowKeys: undefined,
            aggregateColKeys: undefined,
            customLookupBase: undefined,
          };
          const v =
            subExpr.type === "ref"
              ? evalMeasureInState(stepState, subExpr.key, visiting)
              : evalExprNodeIn(subExpr, stepState, false, visiting);
          if (v !== null && Number.isFinite(v)) {
            sum += v;
            count += 1;
          }
        }
        if (count === 0) return null;
        top().sawNonNull = true;
        const out = sum / count;
        return out === 0 ? 0 : out;
      },
    };

    const resolve = (refKey: string, raw = false): number | null => {
      const v = evalMeasureInState(state, refKey, visiting);
      if (v !== null) {
        top().sawNonNull = true;
        return v;
      }
      if (!raw && isSumBase(refKey)) {
        top().coercedNullSum = true;
        return 0;
      }
      return null;
    };

    const res = evalCalcExpr(node, resolve, outerRaw, hooks);
    const frame = top();
    if (res === null || !Number.isFinite(res)) return null;
    if (frame.coercedNullSum && !frame.sawNonNull) return null;
    return res === 0 ? 0 : res;
  };

  /** Picks the highest-priority formula binding (`col` -> `row` -> `page`). */
  const pickFormulaBinding = (bindings: readonly FormulaBinding[]): FormulaBinding | null => {
    for (const prio of ["col", "row", "page"] as const) {
      const found = bindings.find((b) => b.priority === prio);
      if (found) return found;
    }
    return null;
  };

  /** Evaluates a measure (base or calculated) in `state`, expanding formula calculated members first. */
  const evalMeasureInState = (
    state: EvalState,
    measureKey: string,
    visiting: Set<string>,
  ): number | null => {
    // 1. Formula calculated dimension member (col -> row -> page precedence)
    const fb = pickFormulaBinding(state.formulaBindings);
    if (fb) {
      const compiled = calcMembers.get(fb.dim);
      const expr = compiled?.exprs.get(fb.key);
      if (!expr) return null;

      const remaining = state.formulaBindings.filter((b) => b !== fb);
      const isSum = isSumBase(measureKey);
      let sawNonNull = false;
      let coerced = false;

      const r = evalMemberExpr(
        expr,
        (refKey, raw) => {
          let nextState: EvalState;
          if (compiled?.exprs.has(refKey)) {
            nextState = {
              ...state,
              formulaBindings: [...remaining, { ...fb, key: refKey }],
              customLookupBase: undefined,
            };
          } else {
            nextState = {
              ...state,
              formulaBindings: remaining,
              overrides: mergeOverridePart(state.overrides, {
                dim: fb.dim,
                kind: "member",
                level: fb.level,
                member: refKey,
              }),
              customLookupBase: undefined,
            };
          }
          const v = evalMeasureInState(nextState, measureKey, visiting);
          if (v !== null) {
            sawNonNull = true;
            return v;
          }
          if (!raw && isSum) {
            coerced = true;
            return 0;
          }
          return null;
        },
        (raw) => {
          const nextState: EvalState = {
            ...state,
            formulaBindings: remaining,
            overrides: mergeOverridePart(state.overrides, { dim: fb.dim, kind: "all" }),
            customLookupBase: undefined,
          };
          const v = evalMeasureInState(nextState, measureKey, visiting);
          if (v !== null) {
            sawNonNull = true;
            return v;
          }
          if (!raw && isSum) {
            coerced = true;
            return 0;
          }
          return null;
        },
      );

      if (r === null || !Number.isFinite(r)) return null;
      if (coerced && !sawNonNull) return null;
      return r === 0 ? 0 : r;
    }

    // 2. Calculated measure AST
    const ast = calc.get(measureKey);
    if (ast) {
      if (visiting.has(measureKey)) return null;
      visiting.add(measureKey);
      try {
        return evalExprNodeIn(ast, state, false, visiting);
      } finally {
        visiting.delete(measureKey);
      }
    }

    // 3. Base measure lookup
    return resolveBaseMeasureInState(state, measureKey);
  };

  const axes: GridAxes = {
    activeMeasures: plan.activeMeasures,
    measuresAxis: plan.measuresAxis,
    rowFields: plan.rowFields,
    columnFields: plan.columnFields,
    ...(plan.columnField ? { columnField: plan.columnField } : {}),
    rowTuples,
    colTuples,
    allRegularColTuples,
    hiddenColumns: 0,
  };

  return {
    axes,

    evalCell(rowIdx, colTupleIdx, measureKey, useSeries) {
      const rt = rowTuples[rowIdx];
      const ct = colTuples[colTupleIdx];
      const rMap = rowDimMaps[rowIdx] ?? new Map();
      const cMap = colDimMaps[colTupleIdx] ?? new Map();
      const state: EvalState = {
        rowKeyByDim: rMap,
        colKeyByDim: cMap,
        rowSpatialKey: rowSpatialKeys[rowIdx] ?? "",
        colSpatialKey: colSpatialKeys[colTupleIdx] ?? "",
        overrides: [],
        shiftedTime: false,
        formulaBindings: formulaBindingsOf(rt, ct),
        ...(useSeries ? { series: { colKeyByDim: cMap, colTupleIdx, pos: rowIdx } } : {}),
      };
      return evalMeasureInState(state, measureKey, new Set());
    },

    evalTimeAgo(rowIdx, colTupleIdx, measureKey, unit, offset) {
      const rt = rowTuples[rowIdx];
      const ct = colTuples[colTupleIdx];
      if (!rt) return null;
      const rowTimeDim = plan.rowDims.find((d) => d.isTime);
      const colTimeDim = !rowTimeDim ? plan.colDims.find((d) => d.isTime) : undefined;
      const timeDim = rowTimeDim ?? colTimeDim;
      if (!timeDim) return null;

      const rMap = new Map(rowDimMaps[rowIdx] ?? new Map());
      const cMap = new Map(colDimMaps[colTupleIdx] ?? new Map());
      const curKey = rowTimeDim ? rMap.get(timeDim.dim) : cMap.get(timeDim.dim);
      if (!curKey || curKey === ALL_MEMBER_KEY || curKey === NONE_MEMBER_KEY) return null;

      const shiftedKey = shiftTimeMemberByUnit(timeDim.level, curKey, unit, offset);
      if (!shiftedKey) return null;

      if (rowTimeDim) rMap.set(timeDim.dim, shiftedKey);
      else cMap.set(timeDim.dim, shiftedKey);

      const state: EvalState = {
        rowKeyByDim: rMap,
        colKeyByDim: cMap,
        overrides: [],
        shiftedTime: true,
        formulaBindings: formulaBindingsOf(rt, ct),
      };
      return evalMeasureInState(state, measureKey, new Set());
    },

    evalRowMeasure(rowIdx, measureKey, scope: RowMeasureScope) {
      const rt = rowTuples[rowIdx];
      const rKey = rowSpatialKeys[rowIdx] ?? "";
      const rMap = rowDimMaps[rowIdx] ?? new Map();
      const targetColKeys =
        scope.kind === "unbound"
          ? allUniqueColKeys.length > 0
            ? allUniqueColKeys
            : [""]
          : scope.kind === "allRegularCols"
            ? allUniqueColKeys
            : uniqueColKeysFor(scope.colTupleIndices);

      const targetColMaps =
        scope.kind === "unbound" || scope.kind === "allRegularCols"
          ? allUniqueColDimMaps
          : uniqueColDimMapsFor(scope.colTupleIndices);

      const isFullColSet = targetColKeys.length === allUniqueColKeys.length;

      const state: EvalState = {
        rowKeyByDim: rMap,
        colKeyByDim: new Map(),
        overrides: [],
        shiftedTime: false,
        formulaBindings: formulaBindingsOf(rt, undefined),
        aggregateRowKeys: [rMap],
        aggregateColKeys: targetColMaps,
        customLookupBase: (mk) => {
          const bm = baseByKey.get(mk);
          if (!bm) return null;
          if (targetColKeys.length === 1) {
            return lookupCellBase(rKey, targetColKeys[0]!, mk);
          }
          if (bm.aggregate === "distinctCount") {
            if (isFullColSet && distinctRowTotal.has(`${rKey}|${mk}`)) {
              return distinctRowTotal.get(`${rKey}|${mk}`) ?? null;
            }
            throw new CubeQueryError(
              "E_NOT_SUPPORTED",
              `Nicht-additive Zeilensumme für distinctCount-Kennzahl „${mk}“ über gefilterte Spalten wird noch nicht unterstützt.`,
            );
          }
          const slots = targetColKeys.map((ck) => cells.get(`${rKey}${CELL_SEP}${ck}`)?.get(mk));
          return aggregateSlots(bm, slots);
        },
      };

      return evalMeasureInState(state, measureKey, new Set());
    },

    evalOthers(spec: OthersEvalSpec) {
      const excludedRowKeys = uniqueRowKeysFor(spec.excludedRowIndices);
      const excludedRowMaps = uniqueRowDimMapsFor(spec.excludedRowIndices);

      const cellResults = spec.columns.map((col) => {
        if (!col) return null;
        const ct = colTuples[col.colTupleIdx];
        const cKey = colSpatialKeys[col.colTupleIdx] ?? "";
        const cMap = colDimMaps[col.colTupleIdx] ?? new Map();
        const state: EvalState = {
          rowKeyByDim: new Map(),
          colKeyByDim: cMap,
          overrides: [],
          shiftedTime: false,
          formulaBindings: formulaBindingsOf(undefined, ct),
          aggregateRowKeys: excludedRowMaps,
          aggregateColKeys: [cMap],
          customLookupBase: (mk) => {
            const bm = baseByKey.get(mk);
            if (!bm) return null;
            if (bm.aggregate === "distinctCount") {
              throw new CubeQueryError(
                "E_NOT_SUPPORTED",
                `„All others“ für distinctCount-Kennzahl „${mk}“ wird noch nicht unterstützt.`,
              );
            }
            const slots = excludedRowKeys.map((rk) => cells.get(`${rk}${CELL_SEP}${cKey}`)?.get(mk));
            return aggregateSlots(bm, slots);
          },
        };
        return evalMeasureInState(state, col.measureKey, new Set());
      });

      let totals: (number | null)[] | null = null;
      if (spec.totalMeasures) {
        totals = spec.totalMeasures.map((mk) => {
          const state: EvalState = {
            rowKeyByDim: new Map(),
            colKeyByDim: new Map(),
            overrides: [],
            shiftedTime: false,
            formulaBindings: formulaBindingsOf(undefined, undefined),
            aggregateRowKeys: excludedRowMaps,
            aggregateColKeys: allUniqueColDimMaps,
            customLookupBase: (baseKey) => {
              const bm = baseByKey.get(baseKey);
              if (!bm) return null;
              if (bm.aggregate === "distinctCount") {
                throw new CubeQueryError(
                  "E_NOT_SUPPORTED",
                  `„All others“-Zeilensumme für distinctCount-Kennzahl „${baseKey}“ wird noch nicht unterstützt.`,
                );
              }
              const slots: (BaseMeasureCell | undefined)[] = [];
              for (const rk of excludedRowKeys) {
                for (const ck of allUniqueColKeys) {
                  slots.push(cells.get(`${rk}${CELL_SEP}${ck}`)?.get(baseKey));
                }
              }
              return aggregateSlots(bm, slots);
            },
          };
          return evalMeasureInState(state, mk, new Set());
        });
      }

      return { cells: cellResults, totals };
    },

    evalTotals(spec: TotalsEvalSpec) {
      const totalRowIndices =
        spec.excludedForOthersIndices.length > 0
          ? [...spec.keptRegularIndices, ...spec.excludedForOthersIndices]
          : spec.keptRegularIndices;
      const rawTotalRowKeys =
        plan.rowDims.length === 0
          ? [""]
          : uniqueRowKeysFor(totalRowIndices);
      const rawTotalRowMaps =
        plan.rowDims.length === 0
          ? [new Map<string, string>()]
          : uniqueRowDimMapsFor(totalRowIndices);

      // Avoid double-counting `"__ALL__"` parent + its children when `includeAllParent` is active.
      const totalRowKeys =
        hasExpandedAllParentRow && rawTotalRowKeys.length > 1
          ? rawTotalRowKeys.filter((k) => k !== ALL_MEMBER_KEY)
          : rawTotalRowKeys;
      const totalRowMaps =
        hasExpandedAllParentRow && rawTotalRowMaps.length > 1
          ? rawTotalRowMaps.filter((m) => m.get(plan.rowDims[0]!.dim) !== ALL_MEMBER_KEY)
          : rawTotalRowMaps;

      const leafRowCount = sortedRowEntries.filter((e) => !e.isSynthetic && e.key !== ALL_MEMBER_KEY).length;
      const allRowsIncluded =
        plan.rowDims.length === 0 ||
        (!spec.removedRegular && spec.excludedForOthersIndices.length === 0) ||
        totalRowKeys.length === leafRowCount;

      const colTotals = spec.colSpecs.map((cs) => {
        if (!cs) return null;
        const ct = colTuples[cs.colTupleIdx];
        const cKey = colSpatialKeys[cs.colTupleIdx] ?? "";
        const cMap = colDimMaps[cs.colTupleIdx] ?? new Map();
        const state: EvalState = {
          rowKeyByDim: new Map(),
          colKeyByDim: cMap,
          overrides: [],
          shiftedTime: false,
          formulaBindings: formulaBindingsOf(undefined, ct),
          aggregateRowKeys: totalRowMaps,
          aggregateColKeys: [cMap],
          customLookupBase: (mk) => {
            const bm = baseByKey.get(mk);
            if (!bm) return null;
            if (bm.aggregate === "distinctCount") {
              if (totalRowKeys.length === 0) return null;
              if (totalRowKeys.length === 1) {
                return lookupCellBase(totalRowKeys[0]!, cKey, mk);
              }
              if (allRowsIncluded) {
                if (groupedColDims.length === 0 && distinctGrand.has(mk)) {
                  return distinctGrand.get(mk) ?? null;
                }
                if (distinctColTotal.has(`${cKey}|${mk}`)) {
                  return distinctColTotal.get(`${cKey}|${mk}`) ?? null;
                }
              }
              throw new CubeQueryError(
                "E_NOT_SUPPORTED",
                `Nicht-additive Spaltensumme für distinctCount-Kennzahl „${mk}“ nach Zeilenfilter wird noch nicht unterstützt.`,
              );
            }
            const slots = totalRowKeys.map((rk) => cells.get(`${rk}${CELL_SEP}${cKey}`)?.get(mk));
            return aggregateSlots(bm, slots);
          },
        };
        return evalMeasureInState(state, cs.measureKey, new Set());
      });

      let grandTotal: (number | null)[] | undefined;
      if (spec.grandTotalMeasures) {
        const visCols = spec.hasNonMeasureColDim
          ? spec.isV1
            ? allUniqueColKeys
            : uniqueColKeysFor(spec.visibleColTupleIndices)
          : [""];
        const visColMaps = spec.hasNonMeasureColDim
          ? spec.isV1
            ? allUniqueColDimMaps
            : uniqueColDimMapsFor(spec.visibleColTupleIndices)
          : [new Map<string, string>()];
        const allColsIncluded = visCols.length === allUniqueColKeys.length || !spec.hasNonMeasureColDim;

        grandTotal = spec.grandTotalMeasures.map((mk) => {
          const state: EvalState = {
            rowKeyByDim: new Map(),
            colKeyByDim: new Map(),
            overrides: [],
            shiftedTime: false,
            formulaBindings: formulaBindingsOf(undefined, undefined),
            aggregateRowKeys: totalRowMaps,
            aggregateColKeys: visColMaps,
            customLookupBase: (baseKey) => {
              const bm = baseByKey.get(baseKey);
              if (!bm) return null;
              if (bm.aggregate === "distinctCount") {
                if (totalRowKeys.length === 0 || visCols.length === 0) return null;
                if (allRowsIncluded && allColsIncluded && distinctGrand.has(baseKey)) {
                  return distinctGrand.get(baseKey) ?? null;
                }
                throw new CubeQueryError(
                  "E_NOT_SUPPORTED",
                  `Nicht-additive Gesamtsumme für distinctCount-Kennzahl „${baseKey}“ nach Filter wird noch nicht unterstützt.`,
                );
              }
              const slots: (BaseMeasureCell | undefined)[] = [];
              for (const rk of totalRowKeys) {
                for (const ck of visCols) {
                  slots.push(cells.get(`${rk}${CELL_SEP}${ck}`)?.get(baseKey));
                }
              }
              return aggregateSlots(bm, slots);
            },
          };
          return evalMeasureInState(state, mk, new Set());
        });
      }

      return { colTotals, grandTotal };
    },
  };
}
