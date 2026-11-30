"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ReportBuilder } from "@/components/report/builder/ReportBuilder";
import { ReportEditor } from "@/components/report/ReportEditor";
import { ReportChat } from "@/components/report/ReportChat";
import type { EditorReportDef as Def, ReportStatus } from "@/lib/report/editor/store";
import { analysisToMdx } from "@/lib/report/editor/builder/spec";
import type { CubeDef } from "@/lib/cube/schema";
import type { Team } from "@/lib/teams";

/** Report-level data edited by both tabs; the shell owns the single instance. */
export type EditorMeta = {
  title: string;
  description: string;
  team: Team;
  status: ReportStatus;
};

/** The last persisted state; `dirty` compares the fields below against it. */
type Saved = { title: string; description: string; team: Team; mdx: string; status: ReportStatus };

type EditorTab = "builder" | "source";

/**
 * The report editor (`/reports/editor/[slug]`) with two views of the same report:
 *
 * - "Baukasten" (default): the report builder with its live result.
 * - "Quelltext": the MDX source with a preview of the saved state, for reports
 *   with several blocks or free text.
 *
 * Title, description, team, status and the MDX body live here and are passed to
 * both views, so they can never disagree. Both stay mounted; the hidden one is
 * `display: none`, so switching loses nothing.
 *
 * The shell also owns the single save mechanism: one `saved` baseline, one
 * autosave timer (drafts only) and one header with the title/description inputs
 * and the publish/withdraw/delete actions above the tabs. The builder and the
 * source editor only edit `meta`/`mdx` and never save themselves.
 */
export function ReportEditorShell({
  def,
  editableTeams,
  mode,
  cubes,
  initialCube,
}: {
  def: Def;
  editableTeams: Team[];
  mode: "restored" | "fresh" | "hand";
  /** All cubes (built-in and from "Datenmodell"), loaded on the server. */
  cubes: CubeDef[];
  /** A fresh report opened from a cube's "New report" starts with this cube selected. */
  initialCube?: string;
}) {
  const [meta, setMeta] = useState<EditorMeta>({
    title: def.title,
    description: def.description ?? "",
    team: def.team,
    status: def.status,
  });
  // Builder and source show the SAME body. A fresh report is empty in both; an
  // old draft that still holds the former starter text is emptied here too
  // (autosave then stores the empty body), so source never shows text the
  // builder hides. The saved baseline keeps `def.mdx` in that case, so the
  // emptied old draft is saved once.
  const [mdx, setMdx] = useState<string>(mode === "fresh" ? "" : def.mdx);
  const [previewKey, setPreviewKey] = useState(0);
  // Hand-written reports open in the source view
  const [tab, setTab] = useState<EditorTab>(mode === "hand" ? "source" : "builder");

  const onMetaChange = useCallback((patch: Partial<EditorMeta>) => setMeta((m) => ({ ...m, ...patch })), []);
  const onMdxChange = useCallback((next: string) => setMdx(next), []);
  const refresh = useCallback(() => setPreviewKey((k) => k + 1), []);

  // ── The single save mechanism ─────────────────────────────────────────────
  const [saved, setSaved] = useState<Saved>({
    title: def.title,
    description: def.description ?? "",
    team: def.team,
    mdx: def.mdx,
    status: def.status,
  });
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const dirty = meta.title !== saved.title || meta.description !== saved.description || meta.team !== saved.team || mdx !== saved.mdx;
  const isDraft = meta.status === "draft";

  async function save(status?: ReportStatus): Promise<boolean> {
    if (!meta.title.trim()) {
      setSaveError("The report needs a title.");
      return false;
    }
    setSaving(true);
    setSaveError(null);
    const body = { title: meta.title, description: meta.description, team: meta.team, mdx };
    try {
      const res = await fetch(`/api/reports/${def.slug}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...body, status }),
      });
      const data = (await res.json().catch(() => null)) as { report?: { status?: ReportStatus }; error?: string } | null;
      if (!res.ok) {
        setSaveError(data?.error ?? "Saving failed.");
        return false;
      }
      const nextStatus = data?.report?.status ?? meta.status;
      setSaved({ ...body, status: nextStatus });
      onMetaChange({ status: nextStatus });
      refresh();
      return true;
    } catch {
      setSaveError("Network error while saving.");
      return false;
    } finally {
      setSaving(false);
    }
  }
  const saveRef = useRef(save);
  saveRef.current = save;

  // Drafts save themselves; a published report only changes when you say so
  useEffect(() => {
    if (!isDraft || !dirty || !meta.title.trim()) return;
    const timer = window.setTimeout(() => void saveRef.current(), 1200);
    return () => window.clearTimeout(timer);
  }, [isDraft, dirty, meta.title, meta.description, meta.team, mdx]);

  async function remove() {
    if (!window.confirm(`Delete report “${meta.title}” permanently?`)) return;
    const res = await fetch(`/api/reports/${def.slug}`, { method: "DELETE" });
    if (res.ok) window.location.href = "/reports";
    else setSaveError("Deleting failed.");
  }

  return (
    <div className="report-shell">
      {/* The one report header: title/description and the status/actions, above the tabs */}
      <div className="rb-bar">
        <div className="rb-titles">
          <input
            className="rb-title"
            value={meta.title}
            maxLength={160}
            aria-label="Report title"
            placeholder="Report title"
            onChange={(e) => onMetaChange({ title: e.target.value })}
          />
          <input
            className="rb-desc"
            value={meta.description}
            maxLength={400}
            aria-label="Description"
            placeholder="Add description (optional)"
            onChange={(e) => onMetaChange({ description: e.target.value })}
          />
        </div>
        <div className="rb-actions">
          <span className={`rb-state${saveError ? " err" : ""}`} role="status">
            {saveError ?? (saving ? "Saving…" : dirty ? (isDraft ? "Unsaved changes" : "Changes not published yet") : "Saved")}
          </span>
          {!isDraft && <span className="badge published">Published</span>}
          {!isDraft && dirty && (
            <button type="button" className="btn small primary" disabled={saving} onClick={() => void save()}>
              Publish changes
            </button>
          )}
          {!isDraft && (
            <a className="btn small ghost" href={`/reports/${def.slug}`}>
              View
            </a>
          )}
          <button
            type="button"
            className={`btn small${isDraft ? " primary" : ""}`}
            disabled={saving || (isDraft && !mdx.trim())}
            title={isDraft && !mdx.trim() ? "Build a report first" : undefined}
            onClick={() => void save(isDraft ? "published" : "draft")}
          >
            {isDraft ? "Publish" : "Withdraw"}
          </button>
          <button type="button" className="btn small ghost danger" disabled={saving} onClick={() => void remove()}>
            Delete
          </button>
        </div>
      </div>

      <div className="report-shell-head">
        <div className="report-tabs" role="tablist" aria-label="Editor view">
          <button type="button" role="tab" aria-selected={tab === "builder"} className={tab === "builder" ? "active" : undefined} onClick={() => setTab("builder")}>
            Builder
          </button>
          <button type="button" role="tab" aria-selected={tab === "source"} className={tab === "source" ? "active" : undefined} onClick={() => setTab("source")}>
            Source
          </button>
        </div>
        {tab === "source" && (
          <div className="report-shell-toolbar">
            <button className="btn small" type="button" onClick={refresh}>
              Refresh preview
            </button>
          </div>
        )}
      </div>

      <div style={{ display: tab === "builder" ? undefined : "none" }}>
        <ReportBuilder
          def={def}
          cubes={cubes}
          meta={meta}
          onMetaChange={onMetaChange}
          mdx={mdx}
          onMdxChange={onMdxChange}
          onOpenSource={() => setTab("source")}
          initialCube={initialCube}
        />
      </div>

      <div className="report-shell-pane" style={{ display: tab === "source" ? undefined : "none" }}>
        <ReportEditor
          def={def}
          editableTeams={editableTeams}
          meta={meta}
          onMetaChange={onMetaChange}
          mdx={mdx}
          onMdxChange={onMdxChange}
        />
        <div className="editor-preview report-shell-preview">
          <div className="editor-pane-label">Preview (last saved state)</div>
          <iframe key={previewKey} src={`/preview/${def.slug}?v=${previewKey}`} title="Preview of the report" className="editor-preview-frame" />
        </div>
      </div>

      {editableTeams.includes(def.team) && (
        <ReportChat
          mode="edit"
          slug={def.slug}
          onApply={(a, patch) => {
            onMdxChange(analysisToMdx(a));
            if (patch) onMetaChange(patch);
          }}
        />
      )}
    </div>
  );
}
