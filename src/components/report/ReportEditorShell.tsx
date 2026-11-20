"use client";

import { useState } from "react";
import { ReportEditor } from "@/components/report/ReportEditor";
import { VisualReportEditor } from "@/components/report/VisualReportEditor";
import type { EditorReportDef as Def, ReportStatus } from "@/lib/report/editor/store";
import type { Team } from "@/lib/teams";

/**
 * Report-level metadata (Titel/Beschreibung/Team/Status) edited by BOTH tabs.
 * The shell owns the single instance; the editors receive it as a prop and
 * patch it via `onMetaChange`, so the tabs can never diverge.
 */
export type EditorMeta = {
  title: string;
  description: string;
  team: Team;
  status: ReportStatus;
};

type EditorTab = "visual" | "mdx";

/**
 * WG1-A – unified editor shell for `/reports/editor/[slug]`.
 *
 * The visual editor is the default view ("Visuell" tab); the MDX source
 * editor is its "Quelltext" tab. Single source of truth: `meta`, `mdx`, the
 * live-preview flag and the preview key live HERE and are passed to both
 * editors as props (the frozen shared contract). Both editors stay MOUNTED
 * at all times – the hidden pane is `display:none` (and therefore inert) – so
 * switching tabs loses no state.
 *
 * Shell-owned, rendered once: the tab bar, the shared toolbar
 * (Live-Vorschau toggle + Vorschau aktualisieren) and BOTH preview iframes
 * (one per editor, same `/preview/[slug]?v=<key>` contract as before). A
 * refresh or a successful save bumps one `previewKey` and reloads both
 * iframes.
 */
export function ReportEditorShell({
  def,
  editableTeams,
  mode,
}: {
  def: Def;
  editableTeams: Team[];
  mode: "restored" | "fresh" | "hand";
}) {
  const [meta, setMeta] = useState<EditorMeta>({
    title: def.title,
    description: def.description ?? "",
    team: def.team,
    status: def.status,
  });
  const [mdx, setMdx] = useState<string>(def.mdx);
  const [live, setLive] = useState(true);
  const [previewKey, setPreviewKey] = useState(0);
  // Hand-authored reports default to the source tab; restored/fresh start visual.
  const [tab, setTab] = useState<EditorTab>(mode === "hand" ? "mdx" : "visual");

  const isDraft = meta.status === "draft";

  function onMetaChange(patch: Partial<EditorMeta>) {
    setMeta((m) => ({ ...m, ...patch }));
  }

  function onMdxChange(next: string) {
    setMdx(next);
  }

  // A successful save (by either editor) is the new persisted state.
  function onSaved() {
    setPreviewKey((k) => k + 1);
  }

  function onRefresh() {
    setPreviewKey((k) => k + 1);
  }

  return (
    <div className="report-shell">
      {/* Tabs: Visuell / Quelltext – segmented control (.report-tabs). */}
      <div className="report-tabs" role="tablist" aria-label="Editoransicht">
        <button
          type="button"
          role="tab"
          id="report-tab-visual"
          aria-selected={tab === "visual"}
          className={tab === "visual" ? "active" : undefined}
          onClick={() => setTab("visual")}
        >
          Visuell
        </button>
        <button
          type="button"
          role="tab"
          id="report-tab-mdx"
          aria-selected={tab === "mdx"}
          className={tab === "mdx" ? "active" : undefined}
          onClick={() => setTab("mdx")}
        >
          Quelltext
        </button>
      </div>

      {/* Shared toolbar (moved from both editors, rendered once). */}
      <div className="report-shell-toolbar">
        <label className="live-toggle">
          <input type="checkbox" checked={live} disabled={!isDraft} onChange={(e) => setLive(e.target.checked)} />
          Live-Vorschau{!isDraft ? " (nur Entwürfe)" : ""}
        </label>
        <button className="btn small" type="button" onClick={onRefresh}>
          Vorschau aktualisieren
        </button>
      </div>

      {/* "Visuell" pane: visual editor (left) + its shell-owned preview (right). */}
      <div className="report-shell-pane" style={{ display: tab === "visual" ? undefined : "none" }}>
        <VisualReportEditor
          def={def}
          editableTeams={editableTeams}
          fresh={mode === "fresh"}
          meta={meta}
          onMetaChange={onMetaChange}
          mdx={mdx}
          onMdxChange={onMdxChange}
          live={live}
          previewKey={previewKey}
          onSaved={onSaved}
          onRefresh={onRefresh}
        />
        <div className="editor-preview report-shell-preview">
          <div className="editor-pane-label">Vorschau (letzter gespeicherter Stand)</div>
          <iframe
            key={previewKey}
            src={`/preview/${def.slug}?v=${previewKey}`}
            title="Vorschau des visuellen Reports"
            className="editor-preview-frame"
          />
        </div>
      </div>

      {/* "Quelltext" pane: MDX editor (left) + its shell-owned preview (right). */}
      <div className="report-shell-pane" style={{ display: tab === "mdx" ? undefined : "none" }}>
        <ReportEditor
          def={def}
          editableTeams={editableTeams}
          meta={meta}
          onMetaChange={onMetaChange}
          mdx={mdx}
          onMdxChange={onMdxChange}
          live={live}
          previewKey={previewKey}
          onSaved={onSaved}
          onRefresh={onRefresh}
        />
        <div className="editor-preview report-shell-preview">
          <div className="editor-pane-label">Vorschau (letzter gespeicherter Stand)</div>
          <iframe
            key={previewKey}
            src={`/preview/${def.slug}?v=${previewKey}`}
            title="Vorschau des Reports"
            className="editor-preview-frame"
          />
        </div>
      </div>
    </div>
  );
}
