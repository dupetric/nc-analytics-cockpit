/**
 * Pure hierarchy tree builder & search filter for v2 dimension cards and
 * cascading Nonempty page-filter dropdowns.
 *
 * Converts the flat per-level lists returned by `/api/cubes/[cubeId]/members`
 * (`LogicalDimensionMembersInfo` + optional `CascadingPageOption`) into nested
 * `HierarchyMemberNode` trees without shipping raw facts to the browser.
 *
 * PURE module: no React, no DOM, importable from client components and scripts.
 */

import type { LogicalDimensionLevelMembers, LogicalDimensionMembersInfo } from "@/lib/cube/api";
import type { CascadingPageOption } from "@/lib/cube/axes";
import { NONE_MEMBER_KEY, NONE_MEMBER_LABEL, TIME_DIM_KEY } from "@/lib/cube/schema";
import { isoWeekOf, timeMemberRange } from "@/lib/cube/time";

export interface HierarchyMemberNode {
  /** Member key (or synthetic group key when `selectable` is false). */
  key: string;
  /** Display label (respecting schema `memberLabels` and report aliases). */
  label: string;
  /** Level key in the hierarchy (e.g. `"Jahr"`, `"Quartal"`, `"Monat"`, `"Tag"`, `"Queue"`). */
  level: string;
  /** Unique node identifier inside the tree (`${level}:${key}`). */
  id: string;
  /** False only for non-selectable visual level headers in multi-level category dims. */
  selectable: boolean;
  /** Direct children (if any). */
  children?: HierarchyMemberNode[];
}

const MONTH_INDEX = new Map<string, number>([
  ["Jan", 0],
  ["Feb", 1],
  ["Mär", 2],
  ["Apr", 3],
  ["Mai", 4],
  ["Jun", 5],
  ["Jul", 6],
  ["Aug", 7],
  ["Sep", 8],
  ["Okt", 9],
  ["Nov", 10],
  ["Dez", 11],
]);

function labelOf(
  lvl: LogicalDimensionLevelMembers,
  key: string,
  aliases?: Record<string, string>,
): string {
  if (key === NONE_MEMBER_KEY) return NONE_MEMBER_LABEL;
  return aliases?.[key] ?? lvl.memberLabels?.[key] ?? key;
}

function allowedMembers(
  lvl: LogicalDimensionLevelMembers,
  cascading?: CascadingPageOption,
): string[] {
  const allowed = cascading?.byLevel[lvl.key];
  if (!allowed) return lvl.members;
  const set = new Set(allowed);
  return lvl.members.filter((m) => set.has(m));
}

function monthToQuarter(monthKey: string): string | null {
  const m = /^([^\s]+)\s+(\d{4})$/.exec(monthKey.trim());
  if (!m) return null;
  const idx = MONTH_INDEX.get(m[1] ?? "");
  if (idx === undefined) return null;
  return `Q${Math.floor(idx / 3) + 1} ${m[2]}`;
}

function dayToMonth(dayKey: string): string | null {
  const m = /^\d{1,2}\.\s*([^\s.]+)\.\s*(\d{4})$/.exec(dayKey.trim());
  if (!m) return null;
  return `${m[1]} ${m[2]}`;
}

function dayToIsoWeek(dayKey: string): string | null {
  const range = timeMemberRange("Tag", dayKey);
  return range ? isoWeekOf(range.from) : null;
}

/** Builds `Jahr -> Quartal -> Monat -> Tag` tree for `Time / default`. */
function buildDefaultTimeTree(
  levels: readonly LogicalDimensionLevelMembers[],
  cascading: CascadingPageOption | undefined,
  aliases: Record<string, string> | undefined,
): HierarchyMemberNode[] {
  const byKey = new Map(levels.map((l) => [l.key, l]));
  const yearLvl = byKey.get("Jahr");
  const qtrLvl = byKey.get("Quartal");
  const monLvl = byKey.get("Monat");
  const dayLvl = byKey.get("Tag");
  if (!yearLvl) return [];

  const daysByMonth = new Map<string, HierarchyMemberNode[]>();
  if (dayLvl) {
    for (const d of allowedMembers(dayLvl, cascading)) {
      const mKey = dayToMonth(d);
      if (!mKey) continue;
      const list = daysByMonth.get(mKey) ?? [];
      list.push({ key: d, label: labelOf(dayLvl, d, aliases), level: "Tag", id: `Tag:${d}`, selectable: true });
      daysByMonth.set(mKey, list);
    }
  }

  const monthsByQuarter = new Map<string, HierarchyMemberNode[]>();
  if (monLvl) {
    for (const m of allowedMembers(monLvl, cascading)) {
      const qKey = monthToQuarter(m);
      if (!qKey) continue;
      const children = daysByMonth.get(m);
      const list = monthsByQuarter.get(qKey) ?? [];
      list.push({
        key: m,
        label: labelOf(monLvl, m, aliases),
        level: "Monat",
        id: `Monat:${m}`,
        selectable: true,
        ...(children?.length ? { children } : {}),
      });
      monthsByQuarter.set(qKey, list);
    }
  }

  const quartersByYear = new Map<string, HierarchyMemberNode[]>();
  if (qtrLvl) {
    for (const q of allowedMembers(qtrLvl, cascading)) {
      const yKey = q.slice(-4);
      const children = monthsByQuarter.get(q);
      const list = quartersByYear.get(yKey) ?? [];
      list.push({
        key: q,
        label: labelOf(qtrLvl, q, aliases),
        level: "Quartal",
        id: `Quartal:${q}`,
        selectable: true,
        ...(children?.length ? { children } : {}),
      });
      quartersByYear.set(yKey, list);
    }
  }

  return allowedMembers(yearLvl, cascading).map((y) => {
    const children = quartersByYear.get(y);
    return {
      key: y,
      label: labelOf(yearLvl, y, aliases),
      level: "Jahr",
      id: `Jahr:${y}`,
      selectable: true,
      ...(children?.length ? { children } : {}),
    };
  });
}

/** Builds `IsoJahr -> IsoWoche -> Tag` tree for `Time / weekly`. */
function buildWeeklyTimeTree(
  levels: readonly LogicalDimensionLevelMembers[],
  cascading: CascadingPageOption | undefined,
  aliases: Record<string, string> | undefined,
): HierarchyMemberNode[] {
  const byKey = new Map(levels.map((l) => [l.key, l]));
  const yearLvl = byKey.get("IsoJahr");
  const weekLvl = byKey.get("IsoWoche");
  const dayLvl = byKey.get("Tag");
  if (!yearLvl) return [];

  const daysByWeek = new Map<string, HierarchyMemberNode[]>();
  if (dayLvl) {
    for (const d of allowedMembers(dayLvl, cascading)) {
      const wKey = dayToIsoWeek(d);
      if (!wKey) continue;
      const list = daysByWeek.get(wKey) ?? [];
      list.push({ key: d, label: labelOf(dayLvl, d, aliases), level: "Tag", id: `Tag:${d}`, selectable: true });
      daysByWeek.set(wKey, list);
    }
  }

  const weeksByYear = new Map<string, HierarchyMemberNode[]>();
  if (weekLvl) {
    for (const w of allowedMembers(weekLvl, cascading)) {
      const yKey = w.slice(0, 4);
      const children = daysByWeek.get(w);
      const list = weeksByYear.get(yKey) ?? [];
      list.push({
        key: w,
        label: labelOf(weekLvl, w, aliases),
        level: "IsoWoche",
        id: `IsoWoche:${w}`,
        selectable: true,
        ...(children?.length ? { children } : {}),
      });
      weeksByYear.set(yKey, list);
    }
  }

  return allowedMembers(yearLvl, cascading).map((y) => {
    const children = weeksByYear.get(y);
    return {
      key: y,
      label: labelOf(yearLvl, y, aliases),
      level: "IsoJahr",
      id: `IsoJahr:${y}`,
      selectable: true,
      ...(children?.length ? { children } : {}),
    };
  });
}

/**
 * Builds the navigable hierarchy tree for one logical dimension and hierarchy.
 * When `cascading` is provided (from `POST /api/cubes/[cubeId]/members` with
 * `nonEmpty.pages: true`), only members present in `cascading.byLevel` remain.
 */
export function buildHierarchyTreeNodes(
  info: LogicalDimensionMembersInfo,
  hierarchyKey: string,
  opts?: { cascading?: CascadingPageOption; memberLabels?: Record<string, string> },
): HierarchyMemberNode[] {
  const hier =
    info.hierarchies.find((h) => h.key === hierarchyKey) ??
    info.hierarchies.find((h) => h.key === info.defaultHierarchy) ??
    info.hierarchies[0];
  if (!hier || hier.levels.length === 0) return [];

  const cascading = opts?.cascading;
  const aliases = opts?.memberLabels;

  if (info.key === TIME_DIM_KEY && hier.key === "default" && hier.levels.length > 1) {
    return buildDefaultTimeTree(hier.levels, cascading, aliases);
  }
  if (info.key === TIME_DIM_KEY && hier.key === "weekly" && hier.levels.length > 1) {
    return buildWeeklyTimeTree(hier.levels, cascading, aliases);
  }

  // Single-level flat dimension (or Weekday / legacy_week)
  if (hier.levels.length === 1 && hier.levels[0]) {
    const lvl = hier.levels[0];
    return allowedMembers(lvl, cascading).map((k) => ({
      key: k,
      label: labelOf(lvl, k, aliases),
      level: lvl.key,
      id: `${lvl.key}:${k}`,
      selectable: true,
    }));
  }

  // Generic multi-level category dimension: group by level so every level's members are pickable
  return hier.levels
    .map<HierarchyMemberNode>((lvl) => ({
      key: `__lvl:${lvl.key}`,
      label: lvl.label,
      level: lvl.key,
      id: `group:${lvl.key}`,
      selectable: false,
      children: allowedMembers(lvl, cascading).map((k) => ({
        key: k,
        label: labelOf(lvl, k, aliases),
        level: lvl.key,
        id: `${lvl.key}:${k}`,
        selectable: true,
      })),
    }))
    .filter((g) => (g.children?.length ?? 0) > 0);
}

/** Counts total selectable nodes in a tree (for showing search box from >= 20 members). */
export function countTreeNodes(nodes: readonly HierarchyMemberNode[]): number {
  let n = 0;
  for (const node of nodes) {
    if (node.selectable) n++;
    if (node.children?.length) n += countTreeNodes(node.children);
  }
  return n;
}

/** Filters a hierarchy tree by label, key, or member properties, preserving ancestor paths. */
export function filterTreeNodes(
  nodes: readonly HierarchyMemberNode[],
  query: string,
  properties?: Record<string, Record<string, string>>,
): HierarchyMemberNode[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...nodes];

  const matchesNode = (node: HierarchyMemberNode): boolean => {
    if (!node.selectable) return false;
    if (node.label.toLowerCase().includes(needle) || node.key.toLowerCase().includes(needle)) return true;
    const props = properties?.[node.key];
    if (props) {
      for (const val of Object.values(props)) {
        if (val.toLowerCase().includes(needle)) return true;
      }
    }
    return false;
  };

  const walk = (list: readonly HierarchyMemberNode[]): HierarchyMemberNode[] => {
    const out: HierarchyMemberNode[] = [];
    for (const node of list) {
      const kids = node.children ? walk(node.children) : [];
      if (matchesNode(node) || kids.length > 0) {
        out.push({
          ...node,
          ...(kids.length > 0 ? { children: kids } : node.children ? { children: [] } : {}),
        });
      }
    }
    return out;
  };

  return walk(nodes);
}
