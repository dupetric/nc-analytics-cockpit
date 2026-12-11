"use client";

import { useRef, useState } from "react";
import { CALC_FUNC_NAMES } from "@/lib/cube/expr";
import { MdxQueryError } from "@/lib/cube/mdx";
import { compileDimensionCalculatedMembers } from "@/lib/cube/member-expr";
import type { CalculatedMember } from "@/lib/cube/query";
import type { CubeDimension } from "@/lib/cube/schema";
import { Dialog } from "./Dialog";
import { calculatedMemberKey } from "./measures";
import type { Member } from "./model";

/**
 * Dialog for defining or editing a report-specific calculated member in a
 * dimension (e.g. "Urgent" = Aggregate(Kritisch, Hoch), or "Diff" = [technical] - [basic]).
 *
 * Validates live against `compileDimensionCalculatedMembers` (the exact same
 * parser/cycle-checker the server runs).
 */

type Mode = "aggregate" | "formula";

const OPERATORS = ["+", "-", "*", "/", "(", ")"];

export function MemberFormulaDialog({
  dim,
  knownMembers,
  existing,
  editing,
  onSave,
  onDelete,
  onClose,
}: {
  dim: CubeDimension;
  /** Regular members observed in the cube for this dimension. */
  knownMembers: Member[];
  /** All calculated members already defined on this dimension. */
  existing: CalculatedMember[];
  editing?: CalculatedMember;
  onSave: (cm: CalculatedMember) => void;
  onDelete: (dimKey: string, key: string) => string | null;
  onClose: () => void;
}) {
  const [name, setName] = useState(editing?.label ?? "");
  const [mode, setMode] = useState<Mode>(editing?.expr ? "formula" : "aggregate");
  const [picked, setPicked] = useState<string[]>(editing?.members ?? []);
  const [expr, setExpr] = useState(editing?.expr ?? "");
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const gutter = useRef<HTMLDivElement>(null);

  const others = existing.filter((c) => c.key !== editing?.key);
  const takenKeys = [...(dim.members ?? []), ...knownMembers.map((m) => m.key), ...others.map((c) => c.key)];
  const key = editing?.key ?? calculatedMemberKey(name, takenKeys);

  const candidate: CalculatedMember = {
    dim: dim.key,
    key,
    label: name.trim(),
    ...(mode === "aggregate" ? { members: picked } : { expr: expr.trim() }),
    ...(editing?.unit !== undefined ? { unit: editing.unit } : {}),
    ...(editing?.decimals !== undefined ? { decimals: editing.decimals } : {}),
  };

  const list = editing ? existing.map((c) => (c.key === editing.key ? candidate : c)) : [...existing, candidate];
  let error: string | null = null;
  if (!candidate.label) {
    error = "The calculated member needs a name.";
  } else if (mode === "aggregate" && picked.length === 0) {
    error = "Select at least one member to aggregate.";
  } else if (mode === "formula" && !candidate.expr) {
    error = "A formula is required.";
  } else {
    try {
      compileDimensionCalculatedMembers(dim, list);
    } catch (e) {
      error = e instanceof MdxQueryError ? e.message : "Invalid calculated member.";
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
    <Dialog title={`Calculated member in ${dim.label}`} wide onClose={onClose} onSubmit={() => !error && onSave(candidate)}>
      <div className="eb-formula">
        <div className="eb-formula-main">
          <label className="eb-formula-name">
            <span aria-hidden="true">[{dim.label}].[</span>
            <input
              className="eb-input"
              value={name}
              maxLength={60}
              aria-label="Name of the calculated member"
              placeholder="Name"
              data-autofocus
              onChange={(e) => setName(e.target.value)}
            />
            <span aria-hidden="true">]</span>
          </label>

          <div className="eb-opt-row eb-axis-radios" role="radiogroup" aria-label="Calculation type">
            <label>
              <input type="radio" name="cm-mode" checked={mode === "aggregate"} onChange={() => setMode("aggregate")} /> Aggregate members
            </label>
            <label>
              <input type="radio" name="cm-mode" checked={mode === "formula"} onChange={() => setMode("formula")} /> Formula
            </label>
          </div>

          {mode === "aggregate" ? (
            <>
              <p className="eb-muted">Combines the raw facts of the selected members (exact sums, averages and ratios).</p>
              <div className="eb-chips">
                {knownMembers.map((m) => (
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
                {knownMembers.length === 0 && <span className="eb-muted">No members loaded for this dimension.</span>}
              </div>
            </>
          ) : (
            <>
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
                  rows={6}
                  spellCheck={false}
                  aria-label="Member formula"
                  placeholder="e.g. [Kritisch] + [Hoch] or [technical] - [basic]"
                  onChange={(e) => setExpr(e.target.value)}
                  onScroll={(e) => {
                    if (gutter.current) gutter.current.scrollTop = e.currentTarget.scrollTop;
                  }}
                  onKeyDown={(e) => e.key === "Enter" && e.stopPropagation()}
                />
              </div>
              <p className="eb-muted">
                Reference members in brackets like <code>[key]</code>, or <code>[ALL]</code> for the total across all members.
              </p>
            </>
          )}
          <p className="eb-muted">
            Stable key: <code>{key}</code>
          </p>
        </div>

        {mode === "formula" && (
          <aside className="eb-formula-side" aria-label="Members and operators">
            <h4>Members</h4>
            <div className="eb-chips">
              <button type="button" className="eb-chip" title="Insert [ALL] (total)" onClick={() => insertText("[ALL]")}>
                [ALL]
              </button>
              {knownMembers.slice(0, 30).map((m) => (
                <button key={m.key} type="button" className="eb-chip" title={`Insert [${m.key}]`} onClick={() => insertText(`[${m.key}]`)}>
                  {m.label}
                </button>
              ))}
              {others.map((cm) => (
                <button key={cm.key} type="button" className="eb-chip" title={`Insert [${cm.key}]`} onClick={() => insertText(`[${cm.key}]`)}>
                  {cm.label}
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
        )}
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
              onClick={() => window.confirm(`Delete calculated member “${editing.label}”?`) && setDeleteError(onDelete(dim.key, editing.key))}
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
