"use client";

import { useDraggable, useDroppable } from "@dnd-kit/core";
import { useTranslations } from "next-intl";
import { useCallback, useId } from "react";
import { MEASURES_DIM, type CubeQueryV2 } from "@/lib/cube/query";
import type { CubeDef } from "@/lib/cube/schema";
import { CardMoveMenu, type DragData, type DropData } from "./DimensionTile";
import { Icon } from "./icons";
import { MeasuresPanel } from "./MeasuresPanel";
import type { Zone } from "./model";

/**
 * The movable, NON-REMOVABLE "Measures" card of the v2 report builder.
 *
 * Works identically in `Columns` (default), `Rows`, or `Page filters`:
 * - Draggable & droppable like any dimension card.
 * - Has a ⋮ move/reorder menu (NEVER a Remove item and NEVER a × button).
 * - Expands IN PLACE inside its zone to show `MeasuresPanel`.
 */
export function MeasuresCard({
  zone,
  index,
  count,
  cube,
  query,
  expanded,
  draggingMeasure,
  onToggleExpand,
  onMove,
  onReorder,
  onToggleMeasure,
  onReorderMeasure,
  onDefineMeasure,
  onEditMeasure,
}: {
  zone: Zone;
  index: number;
  count: number;
  cube: CubeDef;
  query: CubeQueryV2;
  expanded: boolean;
  draggingMeasure: boolean;
  onToggleExpand: () => void;
  onMove: (to: Zone) => void;
  onReorder: (toIndex: number) => void;
  onToggleMeasure: (key: string) => void;
  onReorderMeasure: (key: string, target: string) => void;
  onDefineMeasure: () => void;
  onEditMeasure: (key: string) => void;
}) {
  const t = useTranslations("reportBuilder.measures");
  const tCard = useTranslations("reportBuilder.card");
  const tPlace = useTranslations("reportBuilder.placement");
  const panelId = useId();

  const dragId = `${zone}:${MEASURES_DIM}`;
  const drag = useDraggable({
    id: dragId,
    data: { type: "dim", key: MEASURES_DIM, from: zone } satisfies DragData,
  });
  const drop = useDroppable({
    id: `card:${dragId}`,
    data: { type: "zone", zone, target: MEASURES_DIM, index } satisfies DropData,
  });
  const setDrag = drag.setNodeRef;
  const setDrop = drop.setNodeRef;
  const setRef = useCallback(
    (el: HTMLElement | null) => {
      setDrag(el);
      setDrop(el);
    },
    [setDrag, setDrop],
  );

  return (
    <div
      ref={setRef}
      className={`eb-card measures${expanded ? " open" : ""}${drag.isDragging ? " dragging" : ""}${drop.isOver && !drag.isDragging ? " over" : ""}`}
    >
      <div className="eb-card-head">
        <button
          type="button"
          className="eb-card-grip"
          aria-label={tPlace("dragHandle", { name: t("title") })}
          title={tPlace("dragHandle", { name: t("title") })}
          {...drag.listeners}
          {...drag.attributes}
        >
          <Icon name="grip" />
        </button>

        <button
          type="button"
          className="eb-card-toggle"
          aria-expanded={expanded}
          aria-controls={panelId}
          aria-label={expanded ? tCard("collapse", { name: t("title") }) : tCard("expand", { name: t("title") })}
          onClick={onToggleExpand}
        >
          <Icon name={expanded ? "caret" : "chevron"} />
          <span className="eb-card-title">{t("title")}</span>
        </button>

        <div className="eb-card-actions">
          <CardMoveMenu
            label={t("title")}
            zone={zone}
            index={index}
            count={count}
            removable={false}
            onMove={onMove}
            onReorder={onReorder}
          />
        </div>
      </div>

      {expanded && (
        <div id={panelId} className="eb-card-body">
          <MeasuresPanel
            cube={cube}
            query={query}
            dragging={draggingMeasure}
            onToggle={onToggleMeasure}
            onReorder={onReorderMeasure}
            onDefine={onDefineMeasure}
            onEdit={onEditMeasure}
          />
        </div>
      )}
    </div>
  );
}
