"use client";

import { useTranslations } from "next-intl";
import { useState } from "react";
import type { LogicalDimensionMembersInfo } from "@/lib/cube/api";
import type { CubeQueryV2, DimensionSpec } from "@/lib/cube/query";
import type { CubeDef, CubeLogicalDimension } from "@/lib/cube/schema";
import { dimensionCardActions } from "./cardActions";
import { DimensionCard } from "./DimensionCard";
import { useListDrop } from "./DimensionTile";
import { Icon } from "./icons";
import type { CalculatedMemberV2 } from "./measures";
import { isRefusal, type Refusal, type Zone } from "./model";
import { stagedQuery, stagedSpecOf, type StagedSpecs } from "./staged";

/**
 * Top "Dimensions" strip: every logical dimension that is not placed, as the
 * same card that lies in the zones. A card opens here as well; what is chosen in
 * it is a preselection (`staged`) that changes nothing until the card is placed
 * and is then taken along. Dropping a placed regular dimension anywhere on the
 * strip removes it from its zone.
 */
export function DimensionsStrip({
  cube,
  query,
  dims,
  staged,
  logicalInfo,
  membersLoading,
  acceptsDrop,
  onPlace,
  onStage,
  onRefusalText,
  onFlash,
  onOpenMemberFormula,
}: {
  cube: CubeDef | undefined;
  query: CubeQueryV2;
  dims: readonly CubeLogicalDimension[];
  staged: StagedSpecs;
  logicalInfo: Record<string, LogicalDimensionMembersInfo>;
  membersLoading: boolean;
  acceptsDrop: boolean;
  onPlace: (dimKey: string, zone: Zone) => void;
  onStage: (dimKey: string, spec: DimensionSpec | undefined) => void;
  onRefusalText: (r: Refusal) => string;
  onFlash: (text: string) => void;
  onOpenMemberFormula: (dim: CubeLogicalDimension, hierarchy: string, editing?: CalculatedMemberV2) => void;
}) {
  const t = useTranslations("reportBuilder.zones");
  const [search, setSearch] = useState("");
  /** Several cards may be open at once in the strip. */
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const { setNodeRef, isOver } = useListDrop();

  const needle = search.trim().toLowerCase();
  const visible = needle
    ? dims.filter((d) => d.label.toLowerCase().includes(needle) || d.key.toLowerCase().includes(needle))
    : dims;

  const toggleOpen = (key: string) =>
    setOpen((cur) => {
      const next = new Set(cur);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  return (
    <section
      ref={setNodeRef}
      className={`rb-card rb-dims${acceptsDrop ? " accepts" : ""}${isOver && acceptsDrop ? " over" : ""}`}
      aria-label={t("dimensions")}
    >
      <div className="rb-card-head rb-dims-head">
        <span>{t("dimensions")}</span>
        {cube && (
          <div className="eb-dimsearch-wrap">
            <input
              className="eb-input eb-dimsearch"
              type="search"
              value={search}
              placeholder={t("searchDimensions")}
              aria-label={t("searchDimensions")}
              onChange={(e) => setSearch(e.target.value)}
            />
            {search && (
              <button type="button" className="eb-card-btn" aria-label={t("clearSearch")} onClick={() => setSearch("")}>
                <Icon name="close" />
              </button>
            )}
          </div>
        )}
      </div>
      <div className="eb-zone-cards horizontal eb-dimlist">
        {cube &&
          visible.map((d) => {
            const scratch = stagedQuery(query, d.key, staged[d.key]);
            return (
              <div key={d.key} className="eb-card-slot">
                <DimensionCard
                  zone="list"
                  index={0}
                  count={1}
                  dim={d}
                  query={scratch}
                  info={logicalInfo[d.key]}
                  loading={membersLoading}
                  expanded={open.has(d.key)}
                  onToggleExpand={() => toggleOpen(d.key)}
                  onMove={(to) => onPlace(d.key, to)}
                  onReorder={() => undefined}
                  onRemove={() => undefined}
                  {...dimensionCardActions({
                    dim: d,
                    pageZone: false,
                    cube,
                    query: scratch,
                    onApply: (next) => {
                      if (isRefusal(next)) {
                        onFlash(onRefusalText(next));
                        return false;
                      }
                      onStage(d.key, stagedSpecOf(next, d.key));
                      return true;
                    },
                    onRefusalText,
                    onFlash,
                    onOpenMemberFormula,
                  })}
                />
              </div>
            );
          })}
        {visible.length === 0 && (
          <span className="eb-zone-hint">{!cube ? t("noCube") : needle ? t("noMatch") : t("allPlaced")}</span>
        )}
      </div>
    </section>
  );
}
