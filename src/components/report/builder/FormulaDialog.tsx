"use client";

import { useTranslations } from "next-intl";
import { useRef, useState } from "react";
import { CALC_FUNC_NAMES } from "@/lib/cube/expr";
import { CUBE_LIMITS, extendCube, type MeasureFormat } from "@/lib/cube/query";
import {
  cubeLogicalDimensions,
  MEASURE_FORMAT_KINDS,
  type CubeDef,
  type MeasureFormatKind,
} from "@/lib/cube/schema";
import { Dialog } from "@/components/Dialog";
import { calculatedKey, type CalculatedMeasureV2 } from "./measures";

/**
 * Dialog for creating/editing a report-specific v2 calculated measure.
 * Supports formulas up to 500 chars with comparisons, logic, `if`, `isEmpty`,
 * `tuple`, `prevPeriod`, `shift`, `parent`, `cumulative`, `movingAvg`,
 * all 9 `MEASURE_FORMAT_KINDS` formatting presets, live `extendCube` validation,
 * and accessible inline delete confirmation (no `window.confirm`).
 */

const MAX_LEN = CUBE_LIMITS.v2.maxExprLen;
const OPERATORS = ["+", "-", "*", "/", "(", ")", "=", "!=", "<", "<=", ">", ">=", "and", "or", "not"] as const;
const V2_SNIPPETS = [
  { label: "if()", insert: "if(" },
  { label: "isEmpty()", insert: "isEmpty(" },
  { label: "tuple()", insert: "tuple(" },
  { label: "prevPeriod()", insert: "prevPeriod(" },
  { label: "shift()", insert: "shift(" },
  { label: "parent()", insert: "parent(" },
  { label: "cumulative()", insert: "cumulative(" },
  { label: "movingAvg()", insert: "movingAvg(" },
] as const;

const PRESET_DEFAULTS: Record<MeasureFormatKind, { unit?: string; decimals?: number }> = {
  default: {},
  integer: { decimals: 0 },
  decimal: { decimals: 2 },
  intPercent: { unit: "%", decimals: 0 },
  decPercent: { unit: "%", decimals: 2 },
  durationHours: { unit: "h", decimals: 1 },
  durationDays: { unit: "d", decimals: 1 },
  durationHm: {},
  date: {},
};

function initialFormatKind(m: CalculatedMeasureV2 | undefined): MeasureFormatKind {
  if (!m) return "default";
  if (m.format?.kind) return m.format.kind;
  if (m.unit === "%" && m.decimals === 0) return "intPercent";
  if (m.unit === "%") return "decPercent";
  if (m.decimals === 0 && !m.unit) return "integer";
  if (m.decimals === 2 && !m.unit) return "decimal";
  return "default";
}

export function FormulaDialog({
  cube,
  calculated,
  editing,
  onSave,
  onDelete,
  onClose,
}: {
  cube: CubeDef;
  calculated: CalculatedMeasureV2[];
  editing?: CalculatedMeasureV2;
  onSave: (measure: CalculatedMeasureV2) => void;
  onDelete: (key: string) => string | null;
  onClose: () => void;
}) {
  const t = useTranslations("reportBuilder.formula");
  const tCommon = useTranslations("common");
  const [name, setName] = useState(editing?.label ?? "");
  const [expr, setExpr] = useState(editing?.expr ?? "");
  const [formatKind, setFormatKind] = useState<MeasureFormatKind>(initialFormatKind(editing));
  const [unit, setUnit] = useState(editing?.format?.unit ?? editing?.unit ?? "");
  const [decimals, setDecimals] = useState<string>(
    editing?.format?.decimals !== undefined
      ? String(editing.format.decimals)
      : editing?.decimals !== undefined
        ? String(editing.decimals)
        : "",
  );
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const gutter = useRef<HTMLDivElement>(null);

  const others = calculated.filter((c) => c.key !== editing?.key);
  const key =
    editing?.key ??
    calculatedKey(name, [
      ...cube.measures.map((m) => m.key),
      ...cube.dimensions.map((d) => d.key),
      ...others.map((c) => c.key),
    ]);

  const trimmedUnit = unit.trim();
  const parsedDecimals = decimals === "" ? undefined : Number(decimals);
  const validDecimals = parsedDecimals !== undefined && Number.isInteger(parsedDecimals) && parsedDecimals >= 0 && parsedDecimals <= 4 ? parsedDecimals : undefined;

  const format: MeasureFormat | undefined =
    formatKind !== "default" || trimmedUnit || validDecimals !== undefined
      ? {
          kind: formatKind,
          ...(trimmedUnit ? { unit: trimmedUnit } : {}),
          ...(validDecimals !== undefined ? { decimals: validDecimals } : {}),
        }
      : undefined;

  const measure: CalculatedMeasureV2 = {
    key,
    label: name.trim(),
    expr: expr.trim(),
    ...(trimmedUnit ? { unit: trimmedUnit } : {}),
    ...(validDecimals !== undefined ? { decimals: validDecimals } : {}),
    ...(format ? { format } : {}),
  };

  const list = editing ? calculated.map((c) => (c.key === editing.key ? measure : c)) : [...calculated, measure];
  const checked = extendCube(cube, { calculated: list });
  const error = !measure.label
    ? t("errorNoName")
    : !measure.expr
      ? t("errorNoFormula")
      : "error" in checked
        ? checked.error
        : null;
  const pristine = !editing && !name && !expr;
  const lines = Math.max(1, expr.split("\n").length);
  const dims = cubeLogicalDimensions(cube);

  function handleFormatChange(nextKind: MeasureFormatKind) {
    setFormatKind(nextKind);
    const preset = PRESET_DEFAULTS[nextKind];
    setUnit(preset.unit ?? "");
    setDecimals(preset.decimals !== undefined ? String(preset.decimals) : "");
  }

  function insertText(text: string) {
    const el = area.current;
    const start = el?.selectionStart ?? expr.length;
    const end = el?.selectionEnd ?? expr.length;
    const before = expr.slice(0, start);
    const pad = before && !/[\s(,]$/.test(before) && text !== ")" ? " " : "";
    const next = `${before}${pad}${text}${expr.slice(end)}`.slice(0, MAX_LEN);
    setExpr(next);
    const at = Math.min(next.length, start + pad.length + text.length);
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(at, at);
    });
  }

  return (
    <Dialog
      title={editing ? t("titleEdit") : t("titleNew")}
      wide
      onClose={onClose}
      onSubmit={() => !error && onSave(measure)}
    >
      <div className="eb-formula">
        <div className="eb-formula-main">
          <label className="eb-formula-name">
            <span aria-hidden="true">[Measures].[</span>
            <input
              className="eb-input"
              value={name}
              maxLength={60}
              aria-label={t("name")}
              placeholder={t("namePlaceholder")}
              data-autofocus
              onChange={(e) => setName(e.target.value)}
            />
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
              maxLength={MAX_LEN}
              rows={7}
              spellCheck={false}
              aria-label={t("expression")}
              placeholder={t("expressionPlaceholder")}
              onChange={(e) => setExpr(e.target.value)}
              onScroll={(e) => {
                if (gutter.current) gutter.current.scrollTop = e.currentTarget.scrollTop;
              }}
              onKeyDown={(e) => e.key === "Enter" && e.stopPropagation()}
            />
          </div>

          <div className="eb-formula-opts">
            <label className="eb-field">
              {t("format")}
              <select className="eb-input" value={formatKind} onChange={(e) => handleFormatChange(e.target.value as MeasureFormatKind)}>
                {MEASURE_FORMAT_KINDS.map((kind) => (
                  <option key={kind} value={kind}>
                    {t(`formatKinds.${kind}`)}
                  </option>
                ))}
              </select>
            </label>
            <label className="eb-field">
              {t("unit")}
              <input
                className="eb-input"
                maxLength={12}
                value={unit}
                placeholder={t("unitPlaceholder")}
                onChange={(e) => setUnit(e.target.value)}
              />
            </label>
            <label className="eb-field">
              {t("decimals")}
              <select className="eb-input" value={decimals} onChange={(e) => setDecimals(e.target.value)}>
                <option value="">{t("decimalsAuto")}</option>
                <option value="0">0</option>
                <option value="1">1</option>
                <option value="2">2</option>
                <option value="3">3</option>
                <option value="4">4</option>
              </select>
            </label>
          </div>

          <p className="eb-muted">
            <code>{key}</code> · {expr.length}/{MAX_LEN}
          </p>
        </div>

        <aside className="eb-formula-side" aria-label={t("measures")}>
          <h4>{t("measures")}</h4>
          <div className="eb-chips">
            {cube.measures
              .filter((m) => !m.hidden)
              .map((m) => (
                <button key={m.key} type="button" className="eb-chip" title={m.key} onClick={() => insertText(m.key)}>
                  {m.label}
                </button>
              ))}
            {others.map((m) => (
              <button key={m.key} type="button" className="eb-chip" title={m.key} onClick={() => insertText(m.key)}>
                {m.label}
                <span className="eb-chip-calc" aria-hidden="true">
                  =
                </span>
              </button>
            ))}
          </div>

          <h4>{t("operators")}</h4>
          <div className="eb-chips">
            {OPERATORS.map((o) => (
              <button key={o} type="button" className="eb-chip op" onClick={() => insertText(o)}>
                {o}
              </button>
            ))}
          </div>

          <h4>{t("mathFunctions")}</h4>
          <div className="eb-chips">
            {CALC_FUNC_NAMES.map((fn) => (
              <button key={fn} type="button" className="eb-chip" onClick={() => insertText(`${fn}(`)}>
                {fn}()
              </button>
            ))}
          </div>

          <h4>{t("timeAndTuples")}</h4>
          <div className="eb-chips">
            {V2_SNIPPETS.map((s) => (
              <button key={s.label} type="button" className="eb-chip" onClick={() => insertText(s.insert)}>
                {s.label}
              </button>
            ))}
          </div>

          {dims.length > 0 && (
            <>
              <h4>{t("dimensions")}</h4>
              <div className="eb-chips">
                {dims.map((d) => (
                  <button
                    key={d.key}
                    type="button"
                    className="eb-chip"
                    title={`${d.key}="..."`}
                    onClick={() => insertText(`${d.key}=""`)}
                  >
                    {d.label}
                  </button>
                ))}
              </div>
            </>
          )}
        </aside>
      </div>

      {confirmDelete && editing && (
        <div className="eb-confirm-bar" role="alert">
          <span>{t("confirmDelete", { name: editing.label })}</span>
          <span className="eb-dialog-buttons">
            <button
              type="button"
              className="btn small danger"
              onClick={() => {
                const err = onDelete(editing.key);
                if (err) {
                  setDeleteError(err);
                  setConfirmDelete(false);
                }
              }}
            >
              {t("confirmDeleteYes")}
            </button>
            <button type="button" className="btn small" onClick={() => setConfirmDelete(false)}>
              {tCommon("cancel")}
            </button>
          </span>
        </div>
      )}

      <div className="eb-dialog-actions spread">
        <p className="eb-formula-error" role="alert">
          {deleteError ?? (pristine ? "" : error)}
        </p>
        <span className="eb-dialog-buttons">
          <button type="submit" className="btn small primary" disabled={error !== null}>
            {tCommon("save")}
          </button>
          {editing && !confirmDelete && (
            <button type="button" className="btn small danger" onClick={() => setConfirmDelete(true)}>
              {tCommon("delete")}
            </button>
          )}
          <button type="button" className="eb-link-btn" onClick={onClose}>
            {tCommon("cancel")}
          </button>
        </span>
      </div>
    </Dialog>
  );
}
