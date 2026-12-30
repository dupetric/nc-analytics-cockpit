"use client";

import { useTranslations } from "next-intl";
import { useRef, useState } from "react";
import { CALC_FUNC_NAMES } from "@/lib/cube/expr";
import { MdxQueryError } from "@/lib/cube/mdx";
import { compileDimensionCalculatedMembers, type MemberDimLike } from "@/lib/cube/member-expr";
import { CUBE_LIMITS } from "@/lib/cube/query";
import { hierarchyOf, type CubeLogicalDimension } from "@/lib/cube/schema";
import { Dialog } from "@/components/Dialog";
import { calculatedMemberKey, type CalculatedMemberV2 } from "./measures";
import type { Member } from "./model";

/**
 * Dialog for creating or editing a v2 report-specific calculated dimension member
 * (`Aggregate` of selected members, or sandboxed v2 formula over `[member]` / `[ALL]`).
 * Uses accessible inline delete confirmation instead of `window.confirm`.
 */

type Mode = "aggregate" | "formula";
const MAX_LEN = CUBE_LIMITS.v2.maxExprLen;
const OPERATORS = ["+", "-", "*", "/", "(", ")", "=", "!=", "<", "<=", ">", ">=", "and", "or", "not"] as const;

export function MemberFormulaDialog({
  dim,
  hierarchy,
  knownMembers,
  existing,
  editing,
  onSave,
  onDelete,
  onClose,
}: {
  dim: CubeLogicalDimension;
  hierarchy?: string;
  knownMembers: Member[];
  existing: CalculatedMemberV2[];
  editing?: CalculatedMemberV2;
  onSave: (cm: CalculatedMemberV2) => void;
  onDelete: (dimKey: string, key: string) => string | null;
  onClose: () => void;
}) {
  const t = useTranslations("reportBuilder.memberFormula");
  const tCommon = useTranslations("common");
  const [name, setName] = useState(editing?.label ?? "");
  const [mode, setMode] = useState<Mode>(editing?.expr ? "formula" : "aggregate");
  const [picked, setPicked] = useState<string[]>(editing?.members ?? []);
  const [expr, setExpr] = useState(editing?.expr ?? "");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const gutter = useRef<HTMLDivElement>(null);

  const activeHierKey = editing?.hierarchy ?? hierarchy ?? dim.defaultHierarchy;
  const activeHier = hierarchyOf(dim, activeHierKey) ?? dim.hierarchies[0];
  const fixedMembers = activeHier?.levels.length === 1 ? activeHier.levels[0]?.members : undefined;
  const dimLike: MemberDimLike = {
    key: dim.key,
    label: dim.label,
    ...(fixedMembers?.length ? { members: fixedMembers } : {}),
  };

  const others = existing.filter((c) => c.key !== editing?.key);
  const takenKeys = [...(fixedMembers ?? []), ...knownMembers.map((m) => m.key), ...others.map((c) => c.key)];
  const key = editing?.key ?? calculatedMemberKey(name, takenKeys);

  const candidate: CalculatedMemberV2 = {
    dim: dim.key,
    ...(activeHierKey !== dim.defaultHierarchy ? { hierarchy: activeHierKey } : {}),
    key,
    label: name.trim(),
    ...(mode === "aggregate" ? { members: picked } : { expr: expr.trim() }),
    ...(editing?.unit !== undefined ? { unit: editing.unit } : {}),
    ...(editing?.decimals !== undefined ? { decimals: editing.decimals } : {}),
  };

  const list = editing ? existing.map((c) => (c.key === editing.key ? candidate : c)) : [...existing, candidate];
  let error: string | null = null;
  if (!candidate.label) {
    error = t("errorNoName");
  } else if (mode === "aggregate" && picked.length === 0) {
    error = t("errorNoMembers");
  } else if (mode === "formula" && !candidate.expr) {
    error = t("errorNoFormula");
  } else {
    try {
      compileDimensionCalculatedMembers(dimLike, list);
    } catch (e) {
      error = e instanceof MdxQueryError ? e.message : t("errorNoFormula");
    }
  }

  const pristine = !editing && !name && picked.length === 0 && !expr;
  const lines = Math.max(1, expr.split("\n").length);

  function togglePick(memberKey: string) {
    setPicked((prev) => (prev.includes(memberKey) ? prev.filter((k) => k !== memberKey) : [...prev, memberKey]));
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
      title={editing ? t("titleEdit", { dim: dim.label }) : t("titleNew", { dim: dim.label })}
      wide
      onClose={onClose}
      onSubmit={() => !error && onSave(candidate)}
    >
      <div className="eb-formula">
        <div className="eb-formula-main">
          <label className="eb-formula-name">
            <span aria-hidden="true">[{dim.label}].[</span>
            <input
              className="eb-input"
              value={name}
              maxLength={60}
              aria-label={t("name")}
              placeholder={t("namePlaceholder")}
              data-autofocus
              onChange={(e) => setName(e.target.value)}
            />
            <span aria-hidden="true">]</span>
          </label>

          <div className="eb-opt-row eb-axis-radios" role="radiogroup" aria-label={t("mode")}>
            <label>
              <input type="radio" name="cm-mode" checked={mode === "aggregate"} onChange={() => setMode("aggregate")} />
              <span>{t("modeAggregate")}</span>
            </label>
            <label>
              <input type="radio" name="cm-mode" checked={mode === "formula"} onChange={() => setMode("formula")} />
              <span>{t("modeFormula")}</span>
            </label>
          </div>

          {mode === "aggregate" ? (
            <div className="eb-chips">
              {knownMembers.slice(0, 60).map((m) => (
                <button
                  key={m.key}
                  type="button"
                  className="eb-chip"
                  aria-pressed={picked.includes(m.key)}
                  onClick={() => togglePick(m.key)}
                >
                  {m.label}
                </button>
              ))}
              {knownMembers.length === 0 && <span className="eb-muted">{t("noMembers")}</span>}
            </div>
          ) : (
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
                rows={6}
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
          )}

          <p className="eb-muted">
            <code>{key}</code>
            {mode === "formula" ? ` · ${expr.length}/${MAX_LEN}` : ""}
          </p>
        </div>

        {mode === "formula" && (
          <aside className="eb-formula-side" aria-label={t("insertMembers")}>
            <h4>{t("insertMembers")}</h4>
            <div className="eb-chips">
              <button type="button" className="eb-chip" onClick={() => insertText("[ALL]")}>
                [ALL]
              </button>
              {knownMembers.slice(0, 30).map((m) => (
                <button key={m.key} type="button" className="eb-chip" title={`[${m.key}]`} onClick={() => insertText(`[${m.key}]`)}>
                  {m.label}
                </button>
              ))}
              {others.map((cm) => (
                <button key={cm.key} type="button" className="eb-chip" title={`[${cm.key}]`} onClick={() => insertText(`[${cm.key}]`)}>
                  {cm.label}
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
              <button type="button" className="eb-chip" onClick={() => insertText("if(")}>
                if()
              </button>
              <button type="button" className="eb-chip" onClick={() => insertText("isEmpty(")}>
                isEmpty()
              </button>
            </div>
            <div className="eb-chips">
              {CALC_FUNC_NAMES.map((fn) => (
                <button key={fn} type="button" className="eb-chip" onClick={() => insertText(`${fn}(`)}>
                  {fn}()
                </button>
              ))}
            </div>
          </aside>
        )}
      </div>

      {confirmDelete && editing && (
        <div className="eb-confirm-bar" role="alert">
          <span>{t("confirmDelete", { name: editing.label })}</span>
          <span className="eb-dialog-buttons">
            <button
              type="button"
              className="btn small danger"
              onClick={() => {
                const err = onDelete(dim.key, editing.key);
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
