import type { CubeQueryV2, MemberRef } from "@/lib/cube/query";
import type { CubeDef, CubeLogicalDimension } from "@/lib/cube/schema";
import type { TimeFilter } from "@/lib/cube/time";
import type { CalculatedMemberV2 } from "./measures";
import {
  addBookmark,
  dimSpec,
  isRefusal,
  removeBookmark,
  selectLevel,
  selectPageMemberSingle,
  setDrilledLevel,
  setExpandAll,
  setTimeFilter,
  switchHierarchy,
  toggleAxisMember,
  togglePageDimension,
  togglePageMemberMulti,
  type Refusal,
} from "./model";

/** The selection callbacks every dimension card takes, whatever zone it lies in. */
export type DimensionCardActions = {
  onToggleMember: (hierarchyKey: string, ref: MemberRef) => void;
  onSelectLevel: (hierarchyKey: string, levelKey: string) => void;
  onSetDrilledLevel: (levelKey: string | null) => void;
  onExpandAll: (expand: boolean) => void;
  onToggleBookmark: (hierarchyKey: string, ref: MemberRef, bookmarked: boolean) => void;
  onTogglePageFilter: () => void;
  onSetTimeFilter: (tf: TimeFilter | null) => string | null;
  onNewCalcMember: (hierarchyKey: string) => void;
  onEditCalcMember: (cm: CalculatedMemberV2) => void;
};

/**
 * Builds the selection callbacks of one dimension card from the pure model
 * actions. `query` is the report query for a placed card and a scratch query
 * (`stagedQuery`) for a card in the "Dimensions" strip; `onApply` stores the
 * outcome accordingly.
 */
export function dimensionCardActions({
  dim,
  pageZone,
  cube,
  query,
  onApply,
  onRefusalText,
  onFlash,
  onOpenMemberFormula,
}: {
  dim: CubeLogicalDimension;
  /** The card lies in Page filters: chips set the page selection. */
  pageZone: boolean;
  cube: CubeDef;
  query: CubeQueryV2;
  onApply: (next: CubeQueryV2 | Refusal) => boolean;
  onRefusalText: (r: Refusal) => string;
  onFlash: (text: string) => void;
  onOpenMemberFormula: (dim: CubeLogicalDimension, hierarchy: string, editing?: CalculatedMemberV2) => void;
}): DimensionCardActions {
  const activeHier = dimSpec(query, dim.key).hierarchy ?? dim.defaultHierarchy;

  /** The query after switching to `hierKey`, or null when that was refused. */
  const inHierarchy = (hierKey: string): CubeQueryV2 | null => {
    if (hierKey === activeHier) return query;
    const sw = switchHierarchy(query, dim.key, hierKey, cube);
    if (isRefusal(sw)) {
      onFlash(onRefusalText(sw));
      return null;
    }
    return sw;
  };

  return {
    onToggleMember: (hierKey, ref) => {
      const base = inHierarchy(hierKey);
      if (!base) return;
      if (base !== query && !pageZone && ref.t === "all") {
        onApply(base);
        return;
      }
      if (pageZone) {
        onApply(ref.t === "all" ? selectPageMemberSingle(base, dim.key, null) : togglePageMemberMulti(base, dim.key, ref));
      } else {
        onApply(toggleAxisMember(base, dim.key, ref, {}, cube));
      }
    },
    onSelectLevel: (hierKey, levelKey) => onApply(selectLevel(query, dim.key, levelKey, hierKey, cube)),
    onSetDrilledLevel: (levelKey) => onApply(setDrilledLevel(query, dim.key, levelKey ?? undefined, cube)),
    onExpandAll: (expand) => onApply(setExpandAll(query, dim.key, expand)),
    onToggleBookmark: (hierKey, ref, bookmarked) => {
      const base = inHierarchy(hierKey);
      if (!base) return;
      onApply(bookmarked ? addBookmark(base, dim.key, ref, true) : removeBookmark(base, dim.key, ref, false));
    },
    onTogglePageFilter: () => onApply(togglePageDimension(query, dim.key, cube)),
    onSetTimeFilter: (tf) => {
      const res = setTimeFilter(query, tf, dim.key, cube);
      if (isRefusal(res)) return onRefusalText(res);
      onApply(res);
      return null;
    },
    onNewCalcMember: (hierKey) => onOpenMemberFormula(dim, hierKey),
    onEditCalcMember: (cm) => onOpenMemberFormula(dim, cm.hierarchy ?? activeHier, cm),
  };
}
