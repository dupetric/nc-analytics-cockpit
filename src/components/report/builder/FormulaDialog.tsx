"use client";

import { useRef, useState } from "react";
import { CALC_FUNC_NAMES } from "@/lib/cube/expr";
import { extendCube, type CalculatedMeasure } from "@/lib/cube/query";
import type { CubeDef } from "@/lib/cube/schema";
import { Dialog } from "./Dialog";
import { calculatedKey } from "./measures";

/**
 * "Define calculated member formula": a measure that only exists in this report,
 * as a formula over the measures of the cube (and over the other report-specific
 * measures). The formula language is the one of the data model: measure keys with
 * `+ - * /` and parentheses, see `expr.ts`.
 *
 * The formula is checked while typing with the same function the server uses
 * (`extendCube`), so "Create" is only possible for a formula that will run.
 */

type Format = "default" | "integer" | "decimal" | "intPercent" | "decPercent";

/**
 * The formats only say how a value is shown: unit and decimals. A percent format
 * does not scale: percentages are stored as 0–100 in this project (see the
 * measures "Schließquote" and "Reopen-Quote"), so the formula multiplies by 100.
 */
const FORMATS: { id: Format; label: string; unit?: string; decimals?: number }[] = [
  { id: "default", label: "default" },
  { id: "integer", label: "Integer (#,###)", decimals: 0 },
  { id: "decimal", label: "Decimal (#,###.##)", decimals: 2 },
  { id: "intPercent", label: "Integer percentage (##%)", unit: "%", decimals: 0 },
  { id: "decPercent", label: "Decimal percentage (##.##%)", unit: "%", decimals: 2 },
];

function formatOf(m: Pick<CalculatedMeasure, "unit" | "decimals"> | undefined): Format {
  if (!m) return "default";
  return FORMATS.find((f) => f.id !== "default" && (f.unit ?? "") === (m.unit ?? "") && f.decimals === m.decimals)?.id ?? "default";
}

const OPERATORS = ["+", "-", "*", "/", "(", ")"];

export function FormulaDialog({
  cube,
  calculated,
  editing,
  onSave,
  onDelete,
  onClose,
}: {
  /** The cube without the report-specific measures. */
  cube: CubeDef;
  /** All report-specific measures of the report. */
  calculated: CalculatedMeasure[];
  /** The measure to change; undefined = define a new one. */
  editing?: CalculatedMeasure;
  onSave: (measure: CalculatedMeasure) => void;
  /** Returns a German message when the measure cannot be deleted. */
  onDelete: (key: string) => string | null;
  onClose: () => void;
}) {
  const [name, setName] = useState(editing?.label ?? "");
  const [expr, setExpr] = useState(editing?.expr ?? "");
  const [format, setFormat] = useState<Format>(formatOf(editing));
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const gutter = useRef<HTMLDivElement>(null);

  const others = calculated.filter((c) => c.key !== editing?.key);
  // The key is made from the name once, when the measure is created. Renaming
  // keeps it: reports and other formulas refer to the key.
  const key = editing?.key ?? calculatedKey(name, [...cube.measures.map((m) => m.key), ...cube.dimensions.map((d) => d.key), ...others.map((c) => c.key)]);

  const chosen = FORMATS.find((f) => f.id === format)!;
  // "default" leaves a format alone that this dialog cannot express (set in the source)
  const keepsOwn = format === "default" && editing && formatOf(editing) === "default";
  const measure: CalculatedMeasure = {
    key,
    label: name.trim(),
    expr: expr.trim(),
    ...(keepsOwn ? (editing.unit !== undefined ? { unit: editing.unit } : {}) : chosen.unit ? { unit: chosen.unit } : {}),
    ...(keepsOwn ? (editing.decimals !== undefined ? { decimals: editing.decimals } : {}) : chosen.decimals !== undefined ? { decimals: chosen.decimals } : {}),
  };

  // Checked in place among the others, so a formula may refer to a measure defined
  // after it and a circle is found.
  const list = editing ? calculated.map((c) => (c.key === editing.key ? measure : c)) : [...calculated, measure];
  const checked = extendCube(cube, { calculated: list });
  const error = !measure.expr ? "A formula is required." : !measure.label ? "The calculated measure needs a name." : "error" in checked ? checked.error : null;
  // an untouched new dialog is not an error yet
  const pristine = !editing && !name && !expr;

  const lines = expr.split("\n").length;

  /** Puts a measure key or an operator where the cursor is. */
  function insertText(text: string) {
    const el = area.current;
    const start = el?.selectionStart ?? expr.length;
    const end = el?.selectionEnd ?? expr.length;
    const before = expr.slice(0, start);
    // keys and operators are separate words
    const pad = before && !/[\s(]$/.test(before) && text !== ")" ? " " : "";
    const next = `${before}${pad}${text}${expr.slice(end)}`.slice(0, 300);
    setExpr(next);
    const at = Math.min(next.length, start + pad.length + text.length);
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(at, at);
    });
  }

  return (
    <Dialog title="Define calculated member formula" wide onClose={onClose} onSubmit={() => !error && onSave(measure)}>
      <div className="eb-formula">
        <div className="eb-formula-main">
          <label className="eb-formula-name">
            <span aria-hidden="true">[Measures].[</span>
            <input className="eb-input" value={name} maxLength={60} aria-label="Name of the calculated measure" placeholder="Name" data-autofocus onChange={(e) => setName(e.target.value)} />
            <span aria-hidden="true">] =</span>
          </label>
          <div className="eb-code">
            <div className="eb-code-gutter" ref={gutter} aria-hidden="true">
              {Array.from({ length: lines }, (_, i) => (
                <span key={i}>{i + 1}</span>
              ))}
            </div>
            <textarea
              ref={area}
              value={expr}
              maxLength={300}
              rows={7}
              spellCheck={false}
              aria-label="Formula"
              onChange={(e) => setExpr(e.target.value)}
              onScroll={(e) => {
                if (gutter.current) gutter.current.scrollTop = e.currentTarget.scrollTop;
              }}
              // Enter is a line break here, not "submit"
              onKeyDown={(e) => e.key === "Enter" && e.stopPropagation()}
            />
          </div>
          <label className="eb-field eb-formula-format">
            Formatting
            <select className="eb-input" value={format} onChange={(e) => setFormat(e.target.value as Format)}>
              {FORMATS.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.label}
                </option>
              ))}
            </select>
          </label>
          <p className="eb-muted">Formula: measure keys with + - * /, parentheses and safe functions (abs, min, max, round, coalesce, nonzero, clamp).</p>
          <p className="eb-muted">
            Key of this measure: <code>{key}</code>. Percent formats only change the display: multiply the value by <code>* 100</code> for a percentage share.
          </p>
        </div>
        <aside className="eb-formula-side" aria-label="Measures">
          <h4>Measures</h4>
          <div className="eb-chips">
            {cube.measures
              .filter((m) => !m.hidden)
              .map((m) => (
                <button key={m.key} type="button" className="eb-chip" title={`Insert ${m.key}`} onClick={() => insertText(m.key)}>
                  {m.label}
                </button>
              ))}
            {others.map((m) => (
              <button key={m.key} type="button" className="eb-chip" title={`Insert ${m.key}`} onClick={() => insertText(m.key)}>
                {m.label}
                <span className="eb-chip-calc">=</span>
              </button>
            ))}
          </div>
          <h4>Operators</h4>
          <div className="eb-chips">
            {OPERATORS.map((o) => (
              <button key={o} type="button" className="eb-chip op" aria-label={`Insert ${o}`} onClick={() => insertText(o)}>
                {o}
              </button>
            ))}
          </div>
          <h4>Functions</h4>
          <div className="eb-chips">
            {CALC_FUNC_NAMES.map((fn) => (
              <button key={fn} type="button" className="eb-chip" title={`Insert ${fn}()`} onClick={() => insertText(`${fn}(`)}>
                {fn}()
              </button>
            ))}
          </div>
        </aside>
      </div>
      <div className="eb-dialog-actions spread">
        <p className="eb-formula-error" role="alert">
          {deleteError ?? (pristine ? "" : error)}
        </p>
        <span className="eb-dialog-buttons">
          <button type="submit" className="btn small primary" disabled={error !== null}>
            {editing ? "Update" : "Create"}
          </button>
          {editing && (
            <button
              type="button"
              className="btn small danger"
              onClick={() => window.confirm(`Delete calculated measure “${editing.label}”?`) && setDeleteError(onDelete(editing.key))}
            >
              Delete
            </button>
          )}
          <button type="button" className="linkbtn" onClick={onClose}>
            cancel
          </button>
        </span>
      </div>
    </Dialog>
  );
}
