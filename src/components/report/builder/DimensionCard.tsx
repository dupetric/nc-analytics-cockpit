"use client";

import { useDraggable, useDroppable } from "@dnd-kit/core";
import { useTranslations } from "next-intl";
import { useCallback, useId, useMemo, useState } from "react";
import type { LogicalDimensionMembersInfo } from "@/lib/cube/api";
import { ALL_MEMBER_KEY, NONE_MEMBER_KEY, type CubeQueryV2, type MemberRef } from "@/lib/cube/query";
import { hierarchyOf, NONE_MEMBER_LABEL, type CubeHierarchy, type CubeLogicalDimension } from "@/lib/cube/schema";
import { RELATIVE_TIME_PRESETS, type TimeFilter } from "@/lib/cube/time";
import { HierarchyMemberTree } from "./DimensionTree";
import { CardMoveMenu, type DragData, type DropData, useZoneLabel } from "./DimensionTile";
import { buildHierarchyTreeNodes, filterTreeNodes, type HierarchyMemberNode } from "./hierarchyTree";
import { Icon } from "./icons";
import type { CalculatedMemberV2 } from "./measures";
import { dimSpec, pageSelection, sameMemberRef, type Place, type Zone } from "./model";
import { TimeFilterControl } from "./TimeFilterControl";

const PLACE_ZONES: readonly Zone[] = ["pages", "columns", "rows"];

/**
 * The card of a logical dimension. It is the same card everywhere: in the
 * "Dimensions" strip (`zone: "list"`, not placed) and in `Page filters`,
 * `Rows` and `Columns`.
 *
 * - Collapsed: drag handle, chevron + dimension name (nothing else in the
 *   title; the selection shows inside the card as pressed chips),
 *   ⋮ move/reorder menu, and × remove button when placed.
 * - Expanded IN PLACE directly inside its zone (never a floating popover),
 *   following eazyBI's 4-section layout:
 *     1. Select individual members (All, relative time chips, calculated members,
 *        bookmarks, selected members + "Define new calculated member" +
 *        "Search and bookmark" with paged hierarchy tree)
 *     2. All hierarchy level members (grouped by hierarchy — NO hierarchy dropdown)
 *     3. Drill into or expand (drilledLevel + Expand all / Collapse all)
 *     4. Filter time (Time dimension only)
 *     Footer: Page filters toggle (on Rows/Columns) + Remove.
 */
export function DimensionCard({
  zone,
  index,
  count,
  dim,
  query,
  info,
  loading,
  expanded,
  onToggleExpand,
  onMove,
  onReorder,
  onRemove,
  onToggleMember,
  onSelectLevel,
  onSetDrilledLevel,
  onExpandAll,
  onToggleBookmark,
  onTogglePageFilter,
  onSetTimeFilter,
  onNewCalcMember,
  onEditCalcMember,
}: {
  /** Where the card lies; `"list"` = the "Dimensions" strip (not placed). */
  zone: Place;
  index: number;
  count: number;
  dim: CubeLogicalDimension;
  query: CubeQueryV2;
  info: LogicalDimensionMembersInfo | undefined;
  loading: boolean;
  expanded: boolean;
  onToggleExpand: () => void;
  /** Moves the card to another zone; for a card in the strip this places it. */
  onMove: (to: Zone) => void;
  onReorder: (toIndex: number) => void;
  onRemove: () => void;
  onToggleMember: (hierarchyKey: string, ref: MemberRef) => void;
  onSelectLevel: (hierarchyKey: string, levelKey: string) => void;
  onSetDrilledLevel: (levelKey: string | null) => void;
  onExpandAll: (expand: boolean) => void;
  onToggleBookmark: (hierarchyKey: string, ref: MemberRef, bookmarked: boolean) => void;
  onTogglePageFilter: () => void;
  onSetTimeFilter: (tf: TimeFilter | null) => string | null;
  onNewCalcMember: (hierarchyKey: string) => void;
  onEditCalcMember: (cm: CalculatedMemberV2) => void;
}) {
  const t = useTranslations("reportBuilder.card");
  const tPlace = useTranslations("reportBuilder.placement");
  const zoneLabel = useZoneLabel();
  const panelId = useId();
  const placed = zone !== "list";
  const [browseOpen, setBrowseOpen] = useState(false);
  const [search, setSearch] = useState("");

  const dragId = `${zone}:${dim.key}`;
  const drag = useDraggable({
    id: dragId,
    data: { type: "dim", key: dim.key, from: zone } satisfies DragData,
  });
  // an unplaced card is no drop target of its own: the whole strip is
  const drop = useDroppable({
    id: `card:${dragId}`,
    data: { type: "zone", zone, target: dim.key, index } satisfies DropData,
    disabled: !placed,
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

  const spec = dimSpec(query, dim.key);
  const activeHierarchyKey = spec.hierarchy ?? dim.defaultHierarchy;
  const activeHierarchy = hierarchyOf(dim, activeHierarchyKey) ?? dim.hierarchies[0];
  const visibleHierarchies: CubeHierarchy[] = useMemo(
    () => dim.hierarchies.filter((h) => !h.hidden || h.key === activeHierarchyKey),
    [dim.hierarchies, activeHierarchyKey],
  );

  const isPageZone = zone === "pages";
  const inPages = (query.pages ?? []).includes(dim.key);
  const pageRefs = pageSelection(query, dim.key);
  const bookmarks = useMemo(() => spec.bookmarks ?? [], [spec.bookmarks]);
  const calcMembers = useMemo(
    () => (query.calculatedMembers ?? []).filter((cm) => cm.dim === dim.key),
    [query.calculatedMembers, dim.key],
  );
  const memberAliases = query.memberLabels?.[dim.key];

  /** Resolve human label for any MemberRef. */
  const labelForMemberKey = useCallback(
    (memberKey: string, levelKey?: string): string => {
      if (memberKey === NONE_MEMBER_KEY) return NONE_MEMBER_LABEL;
      if (memberAliases?.[memberKey]) return memberAliases[memberKey]!;
      if (info) {
        for (const h of info.hierarchies) {
          for (const l of h.levels) {
            if (levelKey && l.key !== levelKey) continue;
            if (l.memberLabels?.[memberKey]) return l.memberLabels[memberKey]!;
          }
        }
      }
      return memberKey;
    },
    [info, memberAliases],
  );

  const labelForRef = useCallback(
    (ref: MemberRef): string => {
      if (ref.t === "all") return activeHierarchy?.allMemberLabel ?? `All ${dim.label}`;
      if (ref.t === "rel") {
        return memberAliases?.[`rel:${ref.id}`] ?? RELATIVE_TIME_PRESETS.find((p) => p.id === ref.id)?.label ?? ref.id;
      }
      if (ref.t === "cm") {
        return memberAliases?.[ref.k] ?? calcMembers.find((c) => c.key === ref.k)?.label ?? ref.k;
      }
      return labelForMemberKey(ref.k, ref.l);
    },
    [activeHierarchy, calcMembers, dim.label, labelForMemberKey, memberAliases],
  );

  /** Whether a chip is currently selected in this zone (page vs axis). */
  const isRefSelected = useCallback(
    (hierKey: string, ref: MemberRef): boolean => {
      if (isPageZone) {
        if (ref.t === "all") return pageRefs.length === 0 && hierKey === activeHierarchyKey;
        return hierKey === activeHierarchyKey && pageRefs.some((r) => sameMemberRef(r, ref));
      }
      if (hierKey !== activeHierarchyKey) return false;
      if (ref.t === "all") {
        if (spec.mode === "all") return !(spec.hiddenParents ?? []).includes(ALL_MEMBER_KEY);
        if (spec.mode === "members") return (spec.members ?? []).some((r) => r.t === "all");
        return false;
      }
      if (spec.mode === "members") {
        return (spec.members ?? []).some((r) => sameMemberRef(r, ref));
      }
      return false;
    },
    [activeHierarchyKey, isPageZone, pageRefs, spec.hiddenParents, spec.members, spec.mode],
  );

  const memberCountFor = useCallback(
    (hierKey: string, levelKey: string): number | undefined => {
      const h = info?.hierarchies.find((x) => x.key === hierKey);
      return h?.levels.find((l) => l.key === levelKey)?.memberCount;
    },
    [info],
  );

  /** Hierarchy tree built lazily only while the Search & bookmark browser is open. */
  const treeNodes = useMemo(() => {
    if (!expanded || !browseOpen || !info) return [];
    const full = buildHierarchyTreeNodes(info, activeHierarchyKey, { memberLabels: memberAliases });
    return search.trim() ? filterTreeNodes(full, search) : full;
  }, [activeHierarchyKey, browseOpen, expanded, info, memberAliases, search]);

  const refForNode = useCallback(
    (node: HierarchyMemberNode): MemberRef =>
      dim.hierarchies.some((h) => h.levels.length > 1) || dim.kind === "time"
        ? { t: "m", k: node.key, l: node.level }
        : { t: "m", k: node.key },
    [dim.hierarchies, dim.kind],
  );

  /** Regular selected members not already represented in bookmarks so the user can see & toggle them. */
  const extraSelectedRefs = useMemo(() => {
    const source = isPageZone ? pageRefs : spec.mode === "members" ? (spec.members ?? []) : [];
    return source.filter((r) => r.t === "m" && !bookmarks.some((b) => sameMemberRef(b, r)));
  }, [bookmarks, isPageZone, pageRefs, spec.members, spec.mode]);

  const canDrillOrExpand = !isPageZone && (activeHierarchy?.levels.length ?? 0) > 1;

  return (
    <div
      ref={setRef}
      className={`eb-card${expanded ? " open" : ""}${drag.isDragging ? " dragging" : ""}${drop.isOver && !drag.isDragging ? " over" : ""}`}
    >
      <div className="eb-card-head">
        <button
          type="button"
          className="eb-card-grip"
          aria-label={tPlace("dragHandle", { name: dim.label })}
          title={tPlace("dragHandle", { name: dim.label })}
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
          aria-label={expanded ? t("collapse", { name: dim.label }) : t("expand", { name: dim.label })}
          onClick={onToggleExpand}
        >
          <Icon name={expanded ? "caret" : "chevron"} />
          <span className="eb-card-title">{dim.label}</span>
        </button>

        <div className="eb-card-actions">
          <CardMoveMenu
            label={dim.label}
            zone={zone}
            index={index}
            count={count}
            removable={placed}
            onMove={onMove}
            onReorder={onReorder}
            onRemove={onRemove}
          />
          {zone !== "list" && (
            <button
              type="button"
              className="eb-card-btn danger"
              aria-label={`${dim.label}: ${t("removeFromZone", { zone: zoneLabel(zone) })}`}
              title={t("removeFromZone", { zone: zoneLabel(zone) })}
              onClick={onRemove}
            >
              <Icon name="close" />
            </button>
          )}
        </div>
      </div>

      {expanded && (
        <div id={panelId} className="eb-card-body">
          {/* 1. Select individual members */}
          <div className="eb-card-section">
            <h4 className="eb-card-heading">{t("selectIndividual")}</h4>
            {visibleHierarchies.map((hier, hi) => {
              const relPresets = dim.kind === "time" ? RELATIVE_TIME_PRESETS.filter((p) => p.hierarchy === hier.key) : [];
              const hierCalc = calcMembers.filter((cm) => (cm.hierarchy ?? dim.defaultHierarchy) === hier.key);
              const isActiveHier = hier.key === activeHierarchyKey;
              return (
                <div key={hier.key} className="eb-card-hier">
                  {visibleHierarchies.length > 1 && hi > 0 && <div className="eb-card-subhead">{hier.label}</div>}
                  <div className="eb-chips">
                    <button
                      type="button"
                      className="eb-chip all"
                      aria-pressed={isRefSelected(hier.key, { t: "all" })}
                      onClick={() => onToggleMember(hier.key, { t: "all" })}
                    >
                      {hier.allMemberLabel}
                    </button>

                    {relPresets.map((preset) => {
                      const ref: MemberRef = { t: "rel", id: preset.id };
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          className="eb-chip"
                          aria-pressed={isRefSelected(hier.key, ref)}
                          onClick={() => onToggleMember(hier.key, ref)}
                        >
                          {preset.label}
                        </button>
                      );
                    })}

                    {hierCalc.map((cm) => {
                      const ref: MemberRef = { t: "cm", k: cm.key };
                      return (
                        <span key={cm.key} className="eb-chip-pair">
                          <button
                            type="button"
                            className="eb-chip"
                            aria-pressed={isRefSelected(hier.key, ref)}
                            onClick={() => onToggleMember(hier.key, ref)}
                          >
                            <span className="eb-chip-calc" aria-hidden="true">
                              =
                            </span>
                            {cm.label}
                          </button>
                          <button
                            type="button"
                            className="eb-link-btn"
                            aria-label={`${cm.label}: ${t("edit")}`}
                            onClick={() => onEditCalcMember(cm)}
                          >
                            {t("edit")}
                          </button>
                        </span>
                      );
                    })}

                    {isActiveHier &&
                      bookmarks.map((bm, bi) => (
                        <span key={`bm-${bi}`} className="eb-chip-pair eb-bm-chip">
                          <button
                            type="button"
                            className="eb-chip"
                            aria-pressed={isRefSelected(hier.key, bm)}
                            onClick={() => onToggleMember(hier.key, bm)}
                          >
                            <Icon name="bookmark" />
                            <span>{labelForRef(bm)}</span>
                          </button>
                          <button
                            type="button"
                            className="eb-chip-mini-x"
                            aria-label={t("bookmarkRemove", { name: labelForRef(bm) })}
                            title={t("bookmarkRemove", { name: labelForRef(bm) })}
                            onClick={() => onToggleBookmark(hier.key, bm, false)}
                          >
                            <Icon name="close" />
                          </button>
                        </span>
                      ))}

                    {isActiveHier &&
                      extraSelectedRefs.map((ref, ri) => (
                        <button
                          key={`sel-${ri}`}
                          type="button"
                          className="eb-chip"
                          aria-pressed={true}
                          onClick={() => onToggleMember(hier.key, ref)}
                        >
                          {labelForRef(ref)}
                        </button>
                      ))}
                  </div>
                </div>
              );
            })}

            <div className="eb-card-links">
              <button type="button" className="eb-link-btn" onClick={() => onNewCalcMember(activeHierarchyKey)}>
                {t("defineCalculatedMember")}
              </button>
              <button
                type="button"
                className="eb-link-btn"
                aria-expanded={browseOpen}
                onClick={() => setBrowseOpen((o) => !o)}
              >
                <Icon name="search" />
                <span>{t("searchAndBookmark")}</span>
              </button>
            </div>

            {browseOpen && (
              <div className="eb-card-browser">
                <div className="eb-search-wrap">
                  <input
                    type="search"
                    className="eb-input eb-search-input"
                    placeholder={t("searchPlaceholder")}
                    aria-label={t("searchPlaceholder")}
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                  />
                  {search && (
                    <button type="button" className="eb-link-btn" onClick={() => setSearch("")}>
                      {t("clearSearch")}
                    </button>
                  )}
                </div>
                {loading && !info ? (
                  <p className="eb-muted">{t("loadingMembers")}</p>
                ) : search.trim() && treeNodes.length === 0 ? (
                  <p className="eb-muted">{t("searchNoMatches")}</p>
                ) : (
                  <div className="eb-card-tree-scroll">
                    <HierarchyMemberTree
                      nodes={treeNodes}
                      isSelected={(node) => isRefSelected(activeHierarchyKey, refForNode(node))}
                      onSelect={(node) => onToggleMember(activeHierarchyKey, refForNode(node))}
                      isBookmarked={(node) => bookmarks.some((b) => sameMemberRef(b, refForNode(node)))}
                      onToggleBookmark={(node) => {
                        const ref = refForNode(node);
                        const exists = bookmarks.some((b) => sameMemberRef(b, ref));
                        onToggleBookmark(activeHierarchyKey, ref, !exists);
                      }}
                    />
                  </div>
                )}
              </div>
            )}
          </div>

          {/* 2. All hierarchy level members (grouped by hierarchy, NO hierarchy dropdown) */}
          <div className="eb-card-section">
            <h4 className="eb-card-heading">{t("allLevelMembers")}</h4>
            {visibleHierarchies.map((hier, hi) => (
              <div key={hier.key} className="eb-card-hier">
                {visibleHierarchies.length > 1 && hi > 0 && <div className="eb-card-subhead">{hier.label}</div>}
                <div className="eb-card-levels">
                  {hier.levels.map((lvl) => {
                    const cnt = memberCountFor(hier.key, lvl.key);
                    const active = !isPageZone && activeHierarchyKey === hier.key && spec.mode === "level" && spec.level === lvl.key;
                    return (
                      <button
                        key={lvl.key}
                        type="button"
                        className="eb-level-btn"
                        aria-pressed={active}
                        title={
                          cnt !== undefined
                            ? t("selectAllAtLevel", { level: lvl.label, count: cnt })
                            : lvl.label
                        }
                        onClick={() => onSelectLevel(hier.key, lvl.key)}
                      >
                        <span>{lvl.label}</span>
                        {cnt !== undefined && <span className="eb-level-count">{cnt}</span>}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>

          {/* 3. Drill into or expand (multi-level hierarchies on Rows / Columns) */}
          {canDrillOrExpand && activeHierarchy && (
            <div className="eb-card-section">
              <h4 className="eb-card-heading">{t("drillIntoOrExpand")}</h4>
              <div className="eb-chips">
                {activeHierarchy.levels.map((lvl) => {
                  const active = spec.drilledLevel === lvl.key;
                  return (
                    <button
                      key={lvl.key}
                      type="button"
                      className="eb-chip"
                      aria-pressed={active}
                      title={t("drillIntoLevel", { level: lvl.label })}
                      onClick={() => onSetDrilledLevel(active ? null : lvl.key)}
                    >
                      {lvl.label}
                    </button>
                  );
                })}
                <button
                  type="button"
                  className="eb-chip"
                  aria-pressed={spec.expandAll === true}
                  onClick={() => onExpandAll(true)}
                >
                  {t("expandAll")}
                </button>
                <button type="button" className="eb-chip" onClick={() => onExpandAll(false)}>
                  {t("collapseAll")}
                </button>
              </div>
            </div>
          )}

          {/* 4. Filter time (Time dimension only) */}
          {dim.kind === "time" && <TimeFilterControl value={spec.timeFilter} onApply={onSetTimeFilter} />}

          {/* Footer: placed = Page filters toggle + Remove; in the strip = the three zones to place it in */}
          {placed ? (
            <div className="eb-card-foot">
              {!isPageZone ? (
                <button
                  type="button"
                  className={`eb-chip${inPages ? " all" : ""}`}
                  aria-pressed={inPages}
                  title={t("pageFiltersToggleTitle")}
                  onClick={onTogglePageFilter}
                >
                  {t("pageFiltersToggle")}
                </button>
              ) : (
                <span />
              )}
              <button type="button" className="eb-link-btn danger" onClick={onRemove}>
                {tPlace("remove")}
              </button>
            </div>
          ) : (
            <div className="eb-card-foot place">
              <span className="eb-card-foot-label">{tPlace("placeIn")}</span>
              {PLACE_ZONES.map((target) => (
                <button key={target} type="button" className="eb-chip" onClick={() => onMove(target)}>
                  {zoneLabel(target)}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
