"use client";

import { useRef, useState } from "react";
import type { EditorMeta } from "@/components/report/ReportEditorShell";
import type { EditorReportDef as Def } from "@/lib/report/editor/store";
import { BLOCK_GROUPS, BLOCK_BY_KEY, REPORT_BLOCKS } from "@/lib/report/editor/blocks";
import type { TeamKey } from "@/lib/teams";

type StatusMsg = { kind: "ok" | "err"; text: string } | null;

const EMPTY_REVISION = "__current__";

/**
 * MDX source editor – the "Source" tab of the unified shell.
 *
 * The shell (ReportEditorShell) owns the report-level state (meta, mdx), the
 * single save mechanism (autosave for drafts, publish/withdraw/delete) and the
 * preview. This component only edits the shared body through `onMdxChange`:
 * the block palette, version restore (with a short "Version loaded." hint),
 * the Tab-key handling and the MDX textarea.
 */
export function ReportEditor(props: {
  def: Def;
  editableTeams: TeamKey[];
  /** Shared report-level metadata (shell-owned). */
  meta: EditorMeta;
  onMetaChange: (patch: Partial<EditorMeta>) => void;
  /** Shared MDX body (shell-owned, saved by the shell). */
  mdx: string;
  onMdxChange: (next: string) => void;
}) {
  const { def: initial, onMdxChange } = props;
  const [msg, setMsg] = useState<StatusMsg>(null);
  const [revisionChoice, setRevisionChoice] = useState(EMPTY_REVISION);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  function insertBlock(key: string) {
    const block = BLOCK_BY_KEY.get(key);
    const ta = textareaRef.current;
    if (!block || !ta) return;
    const start = ta.selectionStart ?? props.mdx.length;
    const end = ta.selectionEnd ?? props.mdx.length;
    const before = props.mdx.slice(0, start);
    const after = props.mdx.slice(end);
    const sepBefore = before.length > 0 && !before.endsWith("\n\n") ? "\n\n" : "";
    const sepAfter = after.length > 0 && !after.startsWith("\n\n") ? "\n\n" : "";
    const nextMdx = before + sepBefore + block.insert.replace(/\s+$/, "") + sepAfter + after;
    onMdxChange(nextMdx);
    // Cursor hinter das eingefügte Snippet setzen.
    const pos = start + sepBefore.length + block.insert.replace(/\s+$/, "").length;
    requestAnimationFrame(() => {
      ta.focus();
      ta.setSelectionRange(pos, pos);
    });
  }

  function restoreRevision(value: string) {
    if (value === EMPTY_REVISION) return;
    onMdxChange(value);
    setRevisionChoice(EMPTY_REVISION);
    setMsg({ kind: "ok", text: "Version loaded." });
  }

  const blocksByGroup = (group: (typeof BLOCK_GROUPS)[number]) => REPORT_BLOCKS.filter((b) => b.group === group);

  return (
    <div className="editor">
      {msg && <p className={`save-note ${msg.kind}`}>{msg.text}</p>}

      {/* ── Toolbar: Bausteine + Versionen (die Shell speichert) ────────── */}
      <div className="editor-toolbar">
        <select
          className="select"
          aria-label="Insert block"
          value=""
          onChange={(e) => {
            if (e.target.value) insertBlock(e.target.value);
            e.target.value = "";
          }}
        >
          <option value="">＋ Insert block…</option>
          {BLOCK_GROUPS.map((group) => (
            <optgroup key={group} label={group}>
              {blocksByGroup(group).map((b) => (
                <option key={b.key} value={b.key} title={b.blurb}>
                  {b.label}
                </option>
              ))}
            </optgroup>
          ))}
        </select>

        <select className="select" aria-label="Restore version" value={revisionChoice} onChange={(e) => restoreRevision(e.target.value)}>
          <option value={EMPTY_REVISION}>Restore version…</option>
          <option value={props.mdx}>Current state</option>
          {initial.revisions.map((r, i) => (
            <option key={i} value={r.mdx}>
              {new Date(r.at).toLocaleString("de-DE", { dateStyle: "short", timeStyle: "short" })} · saved by {r.by}
            </option>
          ))}
        </select>
      </div>

      {/* ── Quelltext (die Vorschau ist shell-eigen, rechts daneben) ────── */}
      <div className="editor-split">
        <div className="editor-source">
          <div className="editor-pane-label">MDX source</div>
          <textarea
            ref={textareaRef}
            className="mdx-textarea"
            value={props.mdx}
            onChange={(e) => onMdxChange(e.target.value)}
            spellCheck={false}
            onKeyDown={(e) => {
              // Tab fügt zwei Leerzeichen ein statt den Fokus zu verlassen.
              if (e.key === "Tab") {
                e.preventDefault();
                const ta = e.currentTarget;
                const start = ta.selectionStart;
                onMdxChange(props.mdx.slice(0, start) + "  " + props.mdx.slice(ta.selectionEnd));
                requestAnimationFrame(() => ta.setSelectionRange(start + 2, start + 2));
              }
            }}
            aria-label="MDX source of the report"
          />
        </div>
      </div>
    </div>
  );
}
