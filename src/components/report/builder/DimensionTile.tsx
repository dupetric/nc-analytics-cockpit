"use client";

import { useDroppable } from "@dnd-kit/core";
import { useTranslations } from "next-intl";
import { Icon } from "./icons";
import type { Place, Zone } from "./model";
import { MenuDivider, MenuItem, Popover, useDropdown } from "./Popover";

/**
 * Shared drag-and-drop contracts, zone drop containers, visible insertion mark,
 * switches and keyboard placement/move menus for the v2 report builder.
 */

/** What is being dragged. */
export type DragData =
  | { type: "dim"; key: string; from: Place }
  | { type: "measure"; key: string };

/** Where a dragged item can land. */
export type DropData =
  | { type: "zone"; zone: Place; index?: number; target?: string }
  | { type: "measure"; key: string };

/** Active insertion indicator computed during pointer drag. */
export type DropIndicator = { zone: Zone; index: number } | null;

const ALL_ZONES: readonly Zone[] = ["pages", "columns", "rows"];

/** Returns the localized label of a report builder zone. */
export function useZoneLabel(): (zone: Zone) => string {
  const t = useTranslations("reportBuilder.zones");
  return (zone: Zone) => {
    switch (zone) {
      case "pages":
        return t("pageFilters");
      case "rows":
        return t("rows");
      case "columns":
        return t("columns");
    }
  };
}

/**
 * Visible drop insertion bar rendered between cards in a zone so the user
 * always sees the exact position a dragged card will land at.
 */
export function InsertionBar({ orientation }: { orientation: "vertical" | "horizontal" }) {
  return <div className={`eb-drop-bar ${orientation}`} aria-hidden="true" />;
}

/** The tile ghost under the pointer while dragging. */
export function TileGhost({ label, measures }: { label: string; measures?: boolean }) {
  return (
    <span className={`eb-tile ghost${measures ? " measures" : ""}`}>
      <Icon name="grip" />
      <b>{label}</b>
    </span>
  );
}

/**
 * A zone cards are dropped into (`Page filters`, `Rows`, `Columns`):
 * renders its header bar, optional switches (`Nonempty`, `Total`), and the
 * cards inside it (which expand IN PLACE right inside this container).
 */
export function DropZone({
  zone,
  label,
  hint,
  accepts,
  orientation = "vertical",
  extra,
  children,
}: {
  zone: Zone;
  label: string;
  /** Shown while the zone holds no card. */
  hint?: string;
  accepts: boolean;
  /** Layout direction of cards inside the zone (Columns = horizontal, Rows/Pages = vertical). */
  orientation?: "vertical" | "horizontal";
  /** Right-hand header control (`Nonempty` / `Total` switch). */
  extra?: React.ReactNode;
  children: React.ReactNode;
}) {
  const { setNodeRef, isOver } = useDroppable({
    id: `zone:${zone}`,
    data: { type: "zone", zone } satisfies DropData,
  });

  return (
    <section
      ref={setNodeRef}
      aria-label={label}
      className={`rb-card eb-zone eb-zone-${orientation}${accepts ? " accepts" : ""}${isOver && accepts ? " over" : ""}`}
    >
      <div className="rb-card-head">
        <span>{label}</span>
        {extra}
      </div>
      <div className={`eb-zone-cards ${orientation}`}>
        {children}
        {hint && <span className="eb-zone-hint">{hint}</span>}
      </div>
    </section>
  );
}

/**
 * Drop target of the "Dimensions" strip: the whole strip, head included.
 * Dropping a placed regular dimension back here removes it from its zone
 * (Measures cannot be removed).
 */
export function useListDrop() {
  return useDroppable({
    id: "zone:list",
    data: { type: "zone", zone: "list" } satisfies DropData,
  });
}

/** Accessible switch with label ("Nonempty", "Total", "Data labels" …). */
export function Switch({
  label,
  checked,
  onChange,
  title,
}: {
  label: string;
  checked: boolean;
  onChange: (next: boolean) => void;
  title?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      className="eb-switch"
      title={title}
      onClick={() => onChange(!checked)}
    >
      <span>{label}</span>
      <i aria-hidden="true" />
    </button>
  );
}

/**
 * Keyboard-accessible ⋮ move/reorder/remove menu for a placed card.
 * Gives keyboard and touch users full parity with drag-and-drop without
 * any implicit default zone.
 */
export function CardMoveMenu({
  label,
  zone,
  index,
  count,
  removable = true,
  onMove,
  onReorder,
  onRemove,
}: {
  label: string;
  /** Where the card lies; `"list"` (the "Dimensions" strip) offers all three zones. */
  zone: Place;
  index: number;
  count: number;
  /** False for the Measures card, which can move freely but never be removed. */
  removable?: boolean;
  onMove: (to: Zone) => void;
  onReorder: (toIndex: number) => void;
  onRemove?: () => void;
}) {
  const t = useTranslations("reportBuilder.placement");
  const zoneLabel = useZoneLabel();
  const dd = useDropdown();
  const otherZones = ALL_ZONES.filter((z) => z !== zone);

  return (
    <>
      <button
        type="button"
        className="eb-card-btn"
        aria-label={`${label}: ${t("moveTitle")}`}
        title={t("moveTitle")}
        {...dd.trigger}
      >
        <Icon name="dotsH" />
      </button>
      {dd.anchor && (
        <Popover anchor={dd.anchor} onClose={dd.close} label={`${label}: ${t("moveTitle")}`} align="right">
          <div className="eb-pop-heading">{zone === "list" ? t("placeIn") : t("moveTo")}</div>
          {otherZones.map((target) => (
            <MenuItem
              key={target}
              onSelect={() => {
                onMove(target);
                dd.close();
              }}
            >
              {zoneLabel(target)}
            </MenuItem>
          ))}
          {count > 1 && (
            <>
              <MenuDivider />
              <MenuItem
                disabled={index <= 0}
                onSelect={() => {
                  onReorder(index - 1);
                  dd.close();
                }}
              >
                {t("moveEarlier")}
              </MenuItem>
              <MenuItem
                disabled={index >= count - 1}
                onSelect={() => {
                  onReorder(index + 1);
                  dd.close();
                }}
              >
                {t("moveLater")}
              </MenuItem>
            </>
          )}
          {removable && onRemove && (
            <>
              <MenuDivider />
              <MenuItem
                danger
                onSelect={() => {
                  onRemove();
                  dd.close();
                }}
              >
                {t("remove")}
              </MenuItem>
            </>
          )}
        </Popover>
      )}
    </>
  );
}
