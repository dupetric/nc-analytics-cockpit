"use client";

import type { LogicalDimensionMembersInfo } from "@/lib/cube/api";
import type { DrillThroughCell } from "@/lib/cube/drillthrough";
import type { CubeQueryV2 } from "@/lib/cube/query";
import type { CubeDef, CubeLogicalDimension } from "@/lib/cube/schema";
import { DrillThroughDialog } from "./DrillThroughDialog";
import { FormulaDialog } from "./FormulaDialog";
import { HeaderMenu, type MenuTarget } from "./HeaderMenu";
import { MemberFormulaDialog } from "./MemberFormulaDialog";
import {
  applyHeaderAction,
  deleteCalculated,
  deleteCalculatedMember,
  saveCalculated,
  saveCalculatedMember,
  type CalculatedMeasureV2,
  type CalculatedMemberV2,
} from "./measures";
import { isRefusal, type Members, type Refusal } from "./model";

export interface MemberFormulaTarget {
  dim: CubeLogicalDimension;
  hierarchy: string;
  editing?: CalculatedMemberV2;
}

/**
 * Renders the modal dialogs & table header popovers of the report builder:
 * `HeaderMenu`, `FormulaDialog`, `MemberFormulaDialog`, and `DrillThroughDialog`.
 */
export function BuilderOverlays({
  cube,
  query,
  timeAgo,
  logicalInfo,
  legacyMembers,
  menu,
  formula,
  memberFormula,
  drillThrough,
  onApply,
  onRefusalText,
  onCloseMenu,
  onCloseFormula,
  onCloseMemberFormula,
  onOpenDrillThrough,
  onCloseDrillThrough,
}: {
  cube: CubeDef;
  query: CubeQueryV2;
  timeAgo: boolean;
  logicalInfo: Record<string, LogicalDimensionMembersInfo>;
  legacyMembers: Members;
  menu: MenuTarget | null;
  formula: { editing?: CalculatedMeasureV2 } | null;
  memberFormula: MemberFormulaTarget | null;
  drillThrough: { cell: DrillThroughCell; title: string } | null;
  onApply: (next: CubeQueryV2 | Refusal) => boolean;
  onRefusalText: (r: Refusal) => string;
  onCloseMenu: () => void;
  onCloseFormula: () => void;
  onCloseMemberFormula: () => void;
  onOpenDrillThrough: (cell: DrillThroughCell, title: string) => void;
  onCloseDrillThrough: () => void;
}) {
  const knownForMenu =
    menu?.kind === "member"
      ? (menu.level ? legacyMembers[menu.level] : undefined) ??
        legacyMembers[menu.dim] ??
        (() => {
          const info = logicalInfo[menu.dim];
          const h = info?.hierarchies[0];
          const lvl = (menu.level ? h?.levels.find((l) => l.key === menu.level) : undefined) ?? h?.levels[h.levels.length - 1];
          return lvl?.members.map((k) => ({ key: k, label: lvl.memberLabels?.[k] ?? k }));
        })()
      : undefined;

  const knownForMemberDialog = (dim: CubeLogicalDimension, hierKey: string) => {
    const info = logicalInfo[dim.key];
    const h = info?.hierarchies.find((x) => x.key === hierKey) ?? info?.hierarchies[0];
    const lvl = h?.levels[h.levels.length - 1];
    if (lvl?.members.length) return lvl.members.map((k) => ({ key: k, label: lvl.memberLabels?.[k] ?? k }));
    return legacyMembers[dim.key] ?? [];
  };

  return (
    <>
      {menu && (
        <HeaderMenu
          target={menu}
          cube={cube}
          query={query}
          timeAgo={timeAgo}
          known={knownForMenu}
          onAction={(action) => onApply(applyHeaderAction(query, action, cube))}
          onDrillThrough={(dim, member, label) => onOpenDrillThrough({ rows: [{ dim, member }] }, label)}
          onClose={onCloseMenu}
        />
      )}

      {formula && (
        <FormulaDialog
          cube={cube}
          calculated={query.calculated ?? []}
          editing={formula.editing}
          onSave={(m) => {
            if (onApply(saveCalculated(query, cube, m))) onCloseFormula();
          }}
          onDelete={(key) => {
            const r = deleteCalculated(query, cube, key);
            if (isRefusal(r)) return onRefusalText(r);
            onApply(r);
            onCloseFormula();
            return null;
          }}
          onClose={onCloseFormula}
        />
      )}

      {memberFormula && (
        <MemberFormulaDialog
          dim={memberFormula.dim}
          hierarchy={memberFormula.hierarchy}
          knownMembers={knownForMemberDialog(memberFormula.dim, memberFormula.hierarchy)}
          existing={(query.calculatedMembers ?? []).filter((cm) => cm.dim === memberFormula.dim.key)}
          editing={memberFormula.editing}
          onSave={(cm) => {
            if (onApply(saveCalculatedMember(query, cube, cm))) onCloseMemberFormula();
          }}
          onDelete={(dimKey, key) => {
            const r = deleteCalculatedMember(query, cube, dimKey, key);
            if (isRefusal(r)) return onRefusalText(r);
            onApply(r);
            onCloseMemberFormula();
            return null;
          }}
          onClose={onCloseMemberFormula}
        />
      )}

      {drillThrough && (
        <DrillThroughDialog
          cubeId={cube.id}
          query={query}
          cell={drillThrough.cell}
          title={drillThrough.title}
          onClose={onCloseDrillThrough}
        />
      )}
    </>
  );
}
