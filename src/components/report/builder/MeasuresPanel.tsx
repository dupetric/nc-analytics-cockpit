"use client";

import { useDraggable, useDroppable } from "@dnd-kit/core";
import { useTranslations } from "next-intl";
import { useCallback, useState } from "react";
import type { CubeQueryV2 } from "@/lib/cube/query";
import type { CubeDef, CubeMeasure } from "@/lib/cube/schema";
import type { DragData, DropData } from "./DimensionTile";
import { Icon } from "./icons";

/**
 * In-place body of the expanded "Measures" card:
 * - Filter measures by name
 * - Selected measures (drag or ← → arrow keys to reorder; last measure cannot be removed)
 * - Collapsible groups:
 *   1. Predefined (cube base measures)
 *   2. User defined (cube-level calculated measures, with read-only "show" formula preview)
 *   3. Report specific (query.calculated, with "edit" link + "Define new")
 */
export function MeasuresPanel({
  cube,
  query,
  dragging,
  onToggle,
  onReorder,
  onDefine,
  onEdit,
}: {
  cube: CubeDef;
  query: CubeQueryV2;
  dragging: boolean;
  onToggle: (key: string) => void;
  onReorder: (key: string, target: string) => void;
  onDefine: () => void;
  onEdit: (key: string) => void;
}) {
  const t = useTranslations("reportBuilder.measures");
  const tCard = useTranslations("reportBuilder.card");
  const [text, setText] = useState("");
  const [openGroups, setOpenGroups] = useState({ predefined: true, userDefined: true, reportSpecific: true });
  const [previewKey, setPreviewKey] = useState<string | null>(null);

  const needle = text.trim().toLowerCase();
  const match = (label: string, key: string) =>
    !needle || label.toLowerCase().includes(needle) || key.toLowerCase().includes(needle);
  const own = query.calculated ?? [];
  const selected = (key: string) => query.measures.includes(key);

  const visibleCubeMeasures = cube.measures.filter((m) => (!m.hidden || selected(m.key)) && match(m.label, m.key));
  const predefined = visibleCubeMeasures.filter((m) => !m.calculated);
  const userDefined = visibleCubeMeasures.filter((m) => Boolean(m.calculated));
  const specific = own.filter((m) => match(m.label, m.key));

  const labelOf = (key: string) =>
    cube.measures.find((m) => m.key === key)?.label ?? own.find((m) => m.key === key)?.label ?? key;

  const previewMeasure = previewKey ? cube.measures.find((m) => m.key === previewKey && m.calculated) : undefined;
  const isSoleSelected = query.measures.length <= 1;

  function toggleGroup(k: keyof typeof openGroups) {
    setOpenGroups((prev) => ({ ...prev, [k]: !prev[k] }));
  }

  return (
    <div className="eb-measures-body">
      <div className="eb-search-wrap">
        <input
          className="eb-input eb-search-input"
          type="search"
          value={text}
          placeholder={t("filterPlaceholder")}
          aria-label={t("filterPlaceholder")}
          onChange={(e) => setText(e.target.value)}
        />
        {text && (
          <button type="button" className="eb-link-btn" onClick={() => setText("")}>
            {tCard("clearSearch")}
          </button>
        )}
      </div>

      {query.measures.length > 0 && (
        <div className="eb-card-section">
          <h4 className="eb-card-heading">
            {t("selected")} <small className="eb-heading-hint">{t("selectedHint")}</small>
          </h4>
          <div className="eb-chips">
            {query.measures.map((key, i) => (
              <SelectedMeasure
                key={key}
                id={key}
                label={labelOf(key)}
                dragging={dragging}
                sole={isSoleSelected}
                onRemove={() => onToggle(key)}
                onStep={(by) => {
                  const target = query.measures[i + by];
                  if (target !== undefined) onReorder(key, target);
                }}
              />
            ))}
          </div>
        </div>
      )}

      {/* Group 1: Predefined */}
      <div className="eb-card-section">
        <button
          type="button"
          className="eb-group-toggle"
          aria-expanded={openGroups.predefined}
          onClick={() => toggleGroup("predefined")}
        >
          <Icon name={openGroups.predefined ? "caret" : "chevron"} />
          <span>{t("predefined")}</span>
          <span className="eb-level-count">{predefined.length}</span>
        </button>
        {openGroups.predefined && (
          <div className="eb-chips">
            {predefined.map((m) => (
              <MeasureChip key={m.key} measure={m} selected={selected(m.key)} onToggle={() => onToggle(m.key)} />
            ))}
            {predefined.length === 0 && needle && <span className="eb-muted">{t("noMatch", { query: text })}</span>}
          </div>
        )}
      </div>

      {/* Group 2: User defined (cube-level calculated measures) */}
      {(userDefined.length > 0 || cube.measures.some((m) => Boolean(m.calculated) && !m.hidden)) && (
        <div className="eb-card-section">
          <button
            type="button"
            className="eb-group-toggle"
            aria-expanded={openGroups.userDefined}
            onClick={() => toggleGroup("userDefined")}
          >
            <Icon name={openGroups.userDefined ? "caret" : "chevron"} />
            <span>{t("userDefined")}</span>
            <span className="eb-level-count">{userDefined.length}</span>
          </button>
          {openGroups.userDefined && (
            <>
              <div className="eb-chips">
                {userDefined.map((m) => (
                  <span key={m.key} className="eb-chip-pair">
                    <MeasureChip measure={m} selected={selected(m.key)} onToggle={() => onToggle(m.key)} />
                    <button
                      type="button"
                      className="eb-link-btn"
                      aria-expanded={previewKey === m.key}
                      aria-label={`${m.label}: ${t("showFormula")}`}
                      onClick={() => setPreviewKey((cur) => (cur === m.key ? null : m.key))}
                    >
                      {tCard("show")}
                    </button>
                  </span>
                ))}
                {userDefined.length === 0 && needle && <span className="eb-muted">{t("noMatch", { query: text })}</span>}
              </div>
              {previewMeasure && (
                <div className="eb-formula-preview" role="region" aria-label={t("formulaPreview", { name: previewMeasure.label })}>
                  <div className="eb-formula-preview-head">
                    <b>{previewMeasure.label}</b>
                    <button
                      type="button"
                      className="eb-link-btn"
                      aria-label={t("closePreview")}
                      onClick={() => setPreviewKey(null)}
                    >
                      <Icon name="close" />
                    </button>
                  </div>
                  <code>{previewMeasure.calculated}</code>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* Group 3: Report specific */}
      <div className="eb-card-section">
        <button
          type="button"
          className="eb-group-toggle"
          aria-expanded={openGroups.reportSpecific}
          onClick={() => toggleGroup("reportSpecific")}
        >
          <Icon name={openGroups.reportSpecific ? "caret" : "chevron"} />
          <span>{t("reportSpecific")}</span>
          <span className="eb-level-count">{specific.length}</span>
        </button>
        {openGroups.reportSpecific && (
          <div className="eb-chips">
            {specific.map((m) => (
              <span key={m.key} className="eb-chip-pair">
                <MeasureChip
                  measure={{ key: m.key, label: m.label, calculated: m.expr }}
                  selected={selected(m.key)}
                  onToggle={() => onToggle(m.key)}
                />
                <button
                  type="button"
                  className="eb-link-btn"
                  aria-label={`${m.label}: ${t("editFormula")}`}
                  onClick={() => onEdit(m.key)}
                >
                  {tCard("edit")}
                </button>
              </span>
            ))}
            <button type="button" className="eb-link-btn eb-define" onClick={onDefine}>
              {t("defineNew")}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function MeasureChip({
  measure,
  selected,
  onToggle,
}: {
  measure: Pick<CubeMeasure, "key" | "label" | "calculated" | "description">;
  selected: boolean;
  onToggle: () => void;
}) {
  return (
    <button type="button" className="eb-chip" aria-pressed={selected} title={measure.description} onClick={onToggle}>
      <span>{measure.label}</span>
      {measure.calculated && (
        <span className="eb-chip-calc" title={`= ${measure.calculated}`} aria-hidden="true">
          =
        </span>
      )}
    </button>
  );
}

function SelectedMeasure({
  id,
  label,
  dragging,
  sole,
  onRemove,
  onStep,
}: {
  id: string;
  label: string;
  dragging: boolean;
  sole: boolean;
  onRemove: () => void;
  onStep: (by: -1 | 1) => void;
}) {
  const t = useTranslations("reportBuilder.measures");
  const drag = useDraggable({ id: `measure:${id}`, data: { type: "measure", key: id } satisfies DragData });
  const drop = useDroppable({ id: `on-measure:${id}`, data: { type: "measure", key: id } satisfies DropData });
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
    <span
      ref={setRef}
      className={`eb-chip selected${drag.isDragging ? " dragging" : ""}${dragging && drop.isOver && !drag.isDragging ? " over" : ""}`}
    >
      <button
        type="button"
        className="eb-chip-grip"
        title={t("selectedHint")}
        {...drag.listeners}
        {...drag.attributes}
        onKeyDown={(e) => {
          if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
          e.preventDefault();
          onStep(e.key === "ArrowLeft" ? -1 : 1);
        }}
      >
        {label}
      </button>
      <button
        type="button"
        className={`eb-chip-x${sole ? " soft-disabled" : ""}`}
        aria-disabled={sole}
        aria-label={sole ? t("cannotDeselectLast") : t("deselect", { name: label })}
        title={sole ? t("cannotDeselectLast") : t("deselect", { name: label })}
        onClick={onRemove}
      >
        <Icon name="close" />
      </button>
    </span>
  );
}
