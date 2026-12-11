"use client";

import { useTranslations } from "next-intl";
import { useMemo, useState } from "react";
import type { LogicalDimensionMembersInfo } from "@/lib/cube/api";
import type { CascadingPageOption } from "@/lib/cube/axes";
import { MEASURES_DIM, NONE_MEMBER_KEY, type CubeQueryV2, type MemberRef } from "@/lib/cube/query";
import { hierarchyOf, NONE_MEMBER_LABEL, type CubeDef, type CubeLogicalDimension } from "@/lib/cube/schema";
import { RELATIVE_TIME_PRESETS } from "@/lib/cube/time";
import { HierarchyMemberTree } from "./DimensionTree";
import { buildHierarchyTreeNodes, countTreeNodes, filterTreeNodes, type HierarchyMemberNode } from "./hierarchyTree";
import { Icon } from "./icons";
import { dimSpec, pageSelection, sameMemberRef } from "./model";
import { Popover, useDropdown } from "./Popover";

/** From this many members on a search input is shown (matching eazyBI). */
const SEARCH_FROM = 20;

/**
 * One page-filter dropdown button above the result table/chart.
 *
 * Works for BOTH logical dimensions (with hierarchy tree, relative time presets,
 * calculated members and cascading `Nonempty` filtering) AND `Measures` when
 * the `Measures` card sits in `Page filters`.
 */
export function PageFilterButton({
  dimKey,
  dim,
  cube,
  query,
  info,
  cascading,
  nonEmptyActive,
  loading,
  onSelectSingle,
  onToggleMulti,
}: {
  dimKey: string;
  dim?: CubeLogicalDimension;
  cube: CubeDef;
  query: CubeQueryV2;
  info?: LogicalDimensionMembersInfo;
  cascading?: CascadingPageOption;
  nonEmptyActive: boolean;
  loading: boolean;
  onSelectSingle: (ref: MemberRef | null) => void;
  onToggleMulti: (ref: MemberRef) => void;
}) {
  const t = useTranslations("reportBuilder.pageFilter");
  const tCard = useTranslations("reportBuilder.card");
  const tMeasures = useTranslations("reportBuilder.measures");
  const menu = useDropdown();
  const selected = pageSelection(query, dimKey);
  const [multiple, setMultiple] = useState(selected.length > 1);
  const [search, setSearch] = useState("");

  const isMeasures = dimKey === MEASURES_DIM;
  const spec = dimSpec(query, dimKey);
  const activeHierarchyKey = dim ? (spec.hierarchy ?? dim.defaultHierarchy) : "default";
  const activeHierarchy = dim ? (hierarchyOf(dim, activeHierarchyKey) ?? dim.hierarchies[0]) : undefined;
  const memberAliases = query.memberLabels?.[dimKey];

  const calcMembers = useMemo(
    () =>
      isMeasures
        ? []
        : (query.calculatedMembers ?? []).filter(
            (cm) => cm.dim === dimKey && (!cm.hierarchy || cm.hierarchy === activeHierarchyKey),
          ),
    [activeHierarchyKey, dimKey, isMeasures, query.calculatedMembers],
  );

  const relPresets = useMemo(
    () => (dim?.kind === "time" ? RELATIVE_TIME_PRESETS.filter((p) => p.hierarchy === activeHierarchyKey) : []),
    [activeHierarchyKey, dim?.kind],
  );

  const measureOptions = useMemo(() => {
    if (!isMeasures) return [];
    return query.measures.map((mk) => ({
      key: mk,
      label: cube.measures.find((m) => m.key === mk)?.label ?? query.calculated?.find((c) => c.key === mk)?.label ?? mk,
    }));
  }, [cube.measures, isMeasures, query.calculated, query.measures]);

  const fullTree = useMemo(() => {
    if (isMeasures || !info) return [];
    return buildHierarchyTreeNodes(info, activeHierarchyKey, {
      cascading: nonEmptyActive ? cascading : undefined,
      memberLabels: memberAliases,
    });
  }, [activeHierarchyKey, cascading, info, isMeasures, memberAliases, nonEmptyActive]);

  const totalTreeNodes = useMemo(() => countTreeNodes(fullTree), [fullTree]);
  const needle = search.trim().toLowerCase();

  const shownTree = useMemo(() => (needle ? filterTreeNodes(fullTree, needle) : fullTree), [fullTree, needle]);
  const shownRel = useMemo(
    () => (needle ? relPresets.filter((p) => p.label.toLowerCase().includes(needle)) : relPresets),
    [needle, relPresets],
  );
  const shownCalc = useMemo(
    () => (needle ? calcMembers.filter((c) => c.label.toLowerCase().includes(needle)) : calcMembers),
    [calcMembers, needle],
  );
  const shownMeasures = useMemo(
    () => (needle ? measureOptions.filter((m) => m.label.toLowerCase().includes(needle)) : measureOptions),
    [measureOptions, needle],
  );

  const labelForRef = (ref: MemberRef): string => {
    if (ref.t === "all") return allLabel;
    if (ref.t === "rel") {
      return memberAliases?.[`rel:${ref.id}`] ?? RELATIVE_TIME_PRESETS.find((p) => p.id === ref.id)?.label ?? ref.id;
    }
    if (ref.t === "cm") {
      return memberAliases?.[ref.k] ?? calcMembers.find((c) => c.key === ref.k)?.label ?? ref.k;
    }
    if (isMeasures) return measureOptions.find((m) => m.key === ref.k)?.label ?? ref.k;
    if (ref.k === NONE_MEMBER_KEY) return NONE_MEMBER_LABEL;
    if (memberAliases?.[ref.k]) return memberAliases[ref.k]!;
    if (info) {
      for (const h of info.hierarchies) {
        for (const l of h.levels) {
          if (ref.l && l.key !== ref.l) continue;
          if (l.memberLabels?.[ref.k]) return l.memberLabels[ref.k]!;
        }
      }
    }
    return ref.k;
  };

  const title = isMeasures ? tMeasures("title") : (dim?.label ?? dimKey);
  const allLabel = isMeasures ? tMeasures("allMeasures") : (activeHierarchy?.allMemberLabel ?? `${title}: ${t("all")}`);

  const buttonText =
    selected.length === 0
      ? allLabel
      : selected.length === 1
        ? `${title}: ${labelForRef(selected[0]!)}`
        : `${title}: ${t("selectedCount", { count: selected.length })}`;

  const totalCount = isMeasures
    ? measureOptions.length
    : totalTreeNodes + relPresets.length + calcMembers.length;

  function close() {
    menu.close();
    setSearch("");
  }

  function pick(ref: MemberRef | null) {
    if (ref === null) {
      onSelectSingle(null);
      if (!multiple) close();
      return;
    }
    if (!multiple) {
      onSelectSingle(ref);
      close();
    } else {
      onToggleMulti(ref);
    }
  }

  function refForNode(node: HierarchyMemberNode): MemberRef {
    const multiLevel = (dim?.hierarchies.some((h) => h.levels.length > 1) ?? false) || dim?.kind === "time";
    return multiLevel ? { t: "m", k: node.key, l: node.level } : { t: "m", k: node.key };
  }

  const isSelected = (ref: MemberRef) => selected.some((r) => sameMemberRef(r, ref));

  return (
    <>
      <button type="button" className={`eb-page${selected.length > 0 ? " set" : ""}`} title={title} {...menu.trigger}>
        <span>{buttonText}</span>
        <Icon name="caret" />
      </button>

      {menu.anchor && (
        <Popover anchor={menu.anchor} onClose={close} label={title} role="dialog" className="eb-pagelist">
          {totalCount >= SEARCH_FROM && (
            <input
              className="eb-input"
              type="search"
              value={search}
              placeholder={t("searchPlaceholder")}
              aria-label={`${t("searchPlaceholder")} ${title}`}
              data-autofocus
              onChange={(e) => setSearch(e.target.value)}
            />
          )}

          <div className="eb-pagelist-items">
            {!needle && (
              <Option
                label={allLabel}
                checked={selected.length === 0}
                multiple={multiple}
                onSelect={() => pick(null)}
              />
            )}

            {isMeasures ? (
              <>
                {shownMeasures.map((m) => {
                  const ref: MemberRef = { t: "m", k: m.key };
                  return (
                    <Option
                      key={m.key}
                      label={m.label}
                      checked={isSelected(ref)}
                      multiple={multiple}
                      onSelect={() => pick(ref)}
                    />
                  );
                })}
                {needle && shownMeasures.length === 0 && <span className="eb-muted">{t("noMatches")}</span>}
              </>
            ) : (
              <>
                {shownRel.length > 0 && (
                  <div className="eb-pagelist-group">
                    <div className="eb-card-subhead">{t("relativeSection")}</div>
                    {shownRel.map((p) => {
                      const ref: MemberRef = { t: "rel", id: p.id };
                      return (
                        <Option
                          key={p.id}
                          label={p.label}
                          checked={isSelected(ref)}
                          multiple={multiple}
                          onSelect={() => pick(ref)}
                        />
                      );
                    })}
                  </div>
                )}

                {shownCalc.length > 0 && (
                  <div className="eb-pagelist-group">
                    <div className="eb-card-subhead">{t("calculatedSection")}</div>
                    {shownCalc.map((cm) => {
                      const ref: MemberRef = { t: "cm", k: cm.key };
                      return (
                        <Option
                          key={cm.key}
                          label={`= ${cm.label}`}
                          checked={isSelected(ref)}
                          multiple={multiple}
                          onSelect={() => pick(ref)}
                        />
                      );
                    })}
                  </div>
                )}

                {loading && !info ? (
                  <span className="eb-muted">{tCard("loadingMembers")}</span>
                ) : shownTree.length > 0 ? (
                  <HierarchyMemberTree
                    nodes={shownTree}
                    multiple={multiple}
                    isSelected={(node) => isSelected(refForNode(node))}
                    onSelect={(node) => pick(refForNode(node))}
                  />
                ) : (
                  needle &&
                  shownRel.length === 0 &&
                  shownCalc.length === 0 && <span className="eb-muted">{t("noMatches")}</span>
                )}
              </>
            )}
          </div>

          {nonEmptyActive && !isMeasures && (
            <div className="eb-pagelist-nonempty">{t("filteredByNonempty")}</div>
          )}

          <div className="eb-pagelist-foot" role="radiogroup" aria-label={t("selectionMode")}>
            <button type="button" role="radio" aria-checked={!multiple} onClick={() => setMultiple(false)}>
              {t("single")}
            </button>
            <button type="button" role="radio" aria-checked={multiple} onClick={() => setMultiple(true)}>
              {t("multiple")}
            </button>
          </div>
        </Popover>
      )}
    </>
  );
}

function Option({
  label,
  checked,
  multiple,
  onSelect,
}: {
  label: string;
  checked: boolean;
  multiple: boolean;
  onSelect: () => void;
}) {
  if (multiple) {
    return (
      <label className="eb-option">
        <input type="checkbox" checked={checked} onChange={onSelect} />
        <span>{label}</span>
      </label>
    );
  }
  return (
    <button type="button" className="eb-option" aria-pressed={checked} onClick={onSelect}>
      <span>{label}</span>
    </button>
  );
}
