"use client";

import { useDraggable, useDroppable } from "@dnd-kit/core";
import { useCallback, useState } from "react";
import type { CubeQuery } from "@/lib/cube/query";
import type { CubeDef, CubeMeasure } from "@/lib/cube/schema";
import type { DragData, DropData } from "./DimensionTile";
import { Icon } from "./icons";

/**
 * The panel of the opened "Measures" tile.
 *
 * - "Selected": the measures of the report in column order. Dragging one onto
 *   another changes the order of the columns.
 * - "Predefined": the measures of the cube. A click selects or deselects one.
 * - "Report specific": calculated measures that only exist in this report.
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
  /** The cube without the report-specific measures. */
  cube: CubeDef;
  query: CubeQuery;
  /** A selected measure is being dragged. */
  dragging: boolean;
  onToggle: (key: string) => void;
  /** `key` takes the position of `target` (both are selected measures). */
  onReorder: (key: string, target: string) => void;
  onDefine: () => void;
  onEdit: (key: string) => void;
}) {
  const [text, setText] = useState("");
  const needle = text.trim().toLowerCase();
  const match = (label: string) => !needle || label.toLowerCase().includes(needle);
  const own = query.calculated ?? [];
  const selected = (key: string) => query.measures.includes(key);
  // legacy measures are not offered, but one an old report uses can be taken out here
  const predefined = cube.measures.filter((m) => (!m.hidden || selected(m.key)) && match(m.label));
  const specific = own.filter((m) => match(m.label));
  const labelOf = (key: string) => cube.measures.find((m) => m.key === key)?.label ?? own.find((m) => m.key === key)?.label ?? key;

  return (
    <section className="eb-panel" aria-label="Measures">
      <div className="eb-panel-head">
        <input
          className="eb-input eb-panel-search"
          type="search"
          value={text}
          placeholder="Filter measures by name"
          aria-label="Filter measures by name"
          data-autofocus
          onChange={(e) => setText(e.target.value)}
        />
      </div>

      {query.measures.length > 0 && (
        <>
          <h4>
            Selected <small>in der Reihenfolge der Spalten – zum Umsortieren ziehen</small>
          </h4>
          <div className="eb-chips">
            {query.measures.map((key, i) => (
              <SelectedMeasure
                key={key}
                id={key}
                label={labelOf(key)}
                dragging={dragging}
                onRemove={() => onToggle(key)}
                onStep={(by) => {
                  const target = query.measures[i + by];
                  if (target !== undefined) onReorder(key, target);
                }}
              />
            ))}
          </div>
        </>
      )}

      <h4>Predefined</h4>
      <div className="eb-chips">
        {predefined.map((m) => (
          <MeasureChip key={m.key} measure={m} selected={selected(m.key)} onToggle={() => onToggle(m.key)} />
        ))}
        {predefined.length === 0 && <span className="eb-muted">Keine Kennzahl passt zu „{text}“.</span>}
      </div>

      <h4>Report specific</h4>
      <div className="eb-chips">
        {specific.map((m) => (
          <span key={m.key} className="eb-chip-pair">
            <MeasureChip measure={{ key: m.key, label: m.label, calculated: m.expr }} selected={selected(m.key)} onToggle={() => onToggle(m.key)} />
            <button type="button" className="linkbtn" aria-label={`${m.label} bearbeiten`} onClick={() => onEdit(m.key)}>
              edit
            </button>
          </span>
        ))}
        <button type="button" className="linkbtn eb-define" onClick={onDefine}>
          Define new report specific calculated measure
        </button>
      </div>
    </section>
  );
}

/** A measure as a toggle. A calculated one carries "=" with its formula as the tooltip. */
function MeasureChip({ measure, selected, onToggle }: { measure: Pick<CubeMeasure, "key" | "label" | "calculated" | "description">; selected: boolean; onToggle: () => void }) {
  return (
    <button type="button" className="eb-chip" aria-pressed={selected} title={measure.description} onClick={onToggle}>
      {measure.label}
      {measure.calculated && (
        <span className="eb-chip-calc" title={`= ${measure.calculated}`} aria-label={`berechnet: ${measure.calculated}`}>
          =
        </span>
      )}
    </button>
  );
}

/** A selected measure: can be dragged onto another selected one to take its place. */
function SelectedMeasure({
  id,
  label,
  dragging,
  onRemove,
  onStep,
}: {
  id: string;
  label: string;
  dragging: boolean;
  onRemove: () => void;
  /** Without the mouse: the arrow keys move the measure one column to the left or right. */
  onStep: (by: -1 | 1) => void;
}) {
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
    <span ref={setRef} className={`eb-chip selected${drag.isDragging ? " dragging" : ""}${dragging && drop.isOver && !drag.isDragging ? " over" : ""}`}>
      <button
        type="button"
        className="eb-chip-grip"
        title="Ziehen oder Pfeiltasten ← →: Reihenfolge der Spalten ändern"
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
      <button type="button" className="eb-chip-x" aria-label={`${label} abwählen`} title="Abwählen" onClick={onRemove}>
        <Icon name="close" />
      </button>
    </span>
  );
}
