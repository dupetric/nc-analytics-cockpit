"use client";

import type { LogicalDimensionMembersInfo } from "@/lib/cube/api";
import { MEASURES_DIM, type CubeQueryV2 } from "@/lib/cube/query";
import { logicalDimension, type CubeDef, type CubeLogicalDimension } from "@/lib/cube/schema";
import { dimensionCardActions } from "./cardActions";
import { DimensionCard } from "./DimensionCard";
import { InsertionBar, type DropIndicator } from "./DimensionTile";
import { MeasuresCard } from "./MeasuresCard";
import { reorderMeasure, toggleMeasure, type CalculatedMeasureV2, type CalculatedMemberV2 } from "./measures";
import { axisDims, type Refusal, type Zone } from "./model";

/**
 * Renders the placed cards (`MeasuresCard` + `DimensionCard`) and live drop
 * insertion indicators (`InsertionBar`) for one builder zone.
 */
export function ZoneCardList({
  zone,
  orientation,
  cube,
  query,
  logicalInfo,
  membersLoading,
  openCard,
  dropIndicator,
  draggingMeasure,
  onToggleOpenCard,
  onMove,
  onReorder,
  onRemove,
  onApply,
  onRefusalText,
  onFlash,
  onOpenFormula,
  onOpenMemberFormula,
}: {
  zone: Zone;
  orientation: "vertical" | "horizontal";
  cube: CubeDef;
  query: CubeQueryV2;
  logicalInfo: Record<string, LogicalDimensionMembersInfo>;
  membersLoading: boolean;
  openCard: { zone: Zone; dim: string } | null;
  dropIndicator: DropIndicator;
  draggingMeasure: boolean;
  onToggleOpenCard: (zone: Zone, dim: string) => void;
  onMove: (dim: string, from: Zone, to: Zone) => void;
  onReorder: (dim: string, zone: Zone, toIndex: number) => void;
  onRemove: (dim: string, zone: Zone) => void;
  onApply: (next: CubeQueryV2 | Refusal) => boolean;
  onRefusalText: (r: Refusal) => string;
  onFlash: (text: string) => void;
  onOpenFormula: (editing?: CalculatedMeasureV2) => void;
  onOpenMemberFormula: (dim: CubeLogicalDimension, hierarchy: string, editing?: CalculatedMemberV2) => void;
}) {
  const keys = axisDims(query, zone);

  return (
    <>
      {keys.map((key, idx) => {
        const showBefore = dropIndicator?.zone === zone && dropIndicator.index === idx;
        const isOpen = openCard?.zone === zone && openCard.dim === key;
        const toggleOpen = () => onToggleOpenCard(zone, key);

        if (key === MEASURES_DIM) {
          return (
            <div key={`${zone}:${key}`} className="eb-card-slot">
              {showBefore && <InsertionBar orientation={orientation} />}
              <MeasuresCard
                zone={zone}
                index={idx}
                count={keys.length}
                cube={cube}
                query={query}
                expanded={isOpen}
                draggingMeasure={draggingMeasure}
                onToggleExpand={toggleOpen}
                onMove={(to) => onMove(MEASURES_DIM, zone, to)}
                onReorder={(toIdx) => onReorder(MEASURES_DIM, zone, toIdx)}
                onToggleMeasure={(mk) => onApply(toggleMeasure(query, mk))}
                onReorderMeasure={(mk, target) => onApply(reorderMeasure(query, mk, target))}
                onDefineMeasure={() => onOpenFormula(undefined)}
                onEditMeasure={(mk) => {
                  const m = (query.calculated ?? []).find((c) => c.key === mk);
                  if (m) onOpenFormula(m);
                }}
              />
            </div>
          );
        }

        const ld = logicalDimension(cube, key);
        if (!ld) return null;
        return (
          <div key={`${zone}:${key}`} className="eb-card-slot">
            {showBefore && <InsertionBar orientation={orientation} />}
            <DimensionCard
              zone={zone}
              index={idx}
              count={keys.length}
              dim={ld}
              query={query}
              info={logicalInfo[ld.key]}
              loading={membersLoading}
              expanded={isOpen}
              onToggleExpand={toggleOpen}
              onMove={(to) => onMove(ld.key, zone, to)}
              onReorder={(toIdx) => onReorder(ld.key, zone, toIdx)}
              onRemove={() => onRemove(ld.key, zone)}
              {...dimensionCardActions({
                dim: ld,
                pageZone: zone === "pages",
                cube,
                query,
                onApply,
                onRefusalText,
                onFlash,
                onOpenMemberFormula,
              })}
            />
          </div>
        );
      })}
      {dropIndicator?.zone === zone && dropIndicator.index === keys.length && (
        <InsertionBar orientation={orientation} />
      )}
    </>
  );
}
