"use client";

import { useCallback, useState } from "react";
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
  /** All data areas (built-in and from "Datenmodell"), loaded on the server. */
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
  const [mdx, setMdx] = useState<string>(def.mdx);
  const [live, setLive] = useState(true);
  const [previewKey, setPreviewKey] = useState(0);
  // Hand-written reports open in the source view
  const [tab, setTab] = useState<EditorTab>(mode === "hand" ? "source" : "builder");

  const isDraft = meta.status === "draft";
  const onMetaChange = useCallback((patch: Partial<EditorMeta>) => setMeta((m) => ({ ...m, ...patch })), []);
  const onMdxChange = useCallback((next: string) => setMdx(next), []);
  const refresh = useCallback(() => setPreviewKey((k) => k + 1), []);

  return (
    <div className="report-shell">
      <div className="report-shell-head">
        <div className="report-tabs" role="tablist" aria-label="Editoransicht">
          <button type="button" role="tab" aria-selected={tab === "builder"} className={tab === "builder" ? "active" : undefined} onClick={() => setTab("builder")}>
            Baukasten
          </button>
          <button type="button" role="tab" aria-selected={tab === "source"} className={tab === "source" ? "active" : undefined} onClick={() => setTab("source")}>
            Quelltext
          </button>
        </div>
        {tab === "source" && (
          <div className="report-shell-toolbar">
            <label className="live-toggle">
              <input type="checkbox" checked={live} disabled={!isDraft} onChange={(e) => setLive(e.target.checked)} />
              Automatisch speichern{!isDraft ? " (nur Entwürfe)" : ""}
            </label>
            <button className="btn small" type="button" onClick={refresh}>
              Vorschau aktualisieren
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
          onSaved={refresh}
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
          live={live}
          previewKey={previewKey}
          onSaved={refresh}
          onRefresh={refresh}
        />
        <div className="editor-preview report-shell-preview">
          <div className="editor-pane-label">Vorschau (letzter gespeicherter Stand)</div>
          <iframe key={previewKey} src={`/preview/${def.slug}?v=${previewKey}`} title="Vorschau des Reports" className="editor-preview-frame" />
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
