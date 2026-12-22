"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CockpitMarkOutline } from "@/components/CockpitMarkOutline";
import { ReportBuilder } from "@/components/report/builder/ReportBuilder";
import { ReportEditor } from "@/components/report/ReportEditor";
import { ReportChat } from "@/components/report/ReportChat";
import { SqlWorkbench, type SqlForkRequest } from "@/components/report/SqlWorkbench";
import type { EditorReportDef as Def, ReportStatus } from "@/lib/report/editor/store";
import { analysisFromMdx, analysisToMdx, type ChartKind } from "@/lib/report/editor/builder/spec";
import type { CubeDef } from "@/lib/cube/schema";
import { sqlReportFromMdx } from "@/lib/sql/guard";
import type { TeamKey } from "@/lib/teams";

/** Report-level data edited by both tabs; the shell owns the single instance. */
export type EditorMeta = {
  title: string;
  description: string;
  team: TeamKey;
  status: ReportStatus;
};

/** The last persisted state; `dirty` compares the fields below against it. */
type Saved = { title: string; description: string; team: TeamKey; mdx: string; status: ReportStatus };

type EditorTab = "builder" | "sql" | "source";
const EDITOR_TABS: EditorTab[] = ["builder", "sql", "source"];
const TAB_LABEL = { builder: "Builder", sql: "SQL", source: "Source" };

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
  back,
  def,
  editableTeams,
  mode,
  cubes,
  initialCube,
  isAdmin = false,
}: {
  back?: { href: string; label: string };
  def: Def;
  editableTeams: TeamKey[];
  mode: "restored" | "sql" | "fresh" | "hand";
  /** All cubes (built-in and from "Datenmodell"), loaded on the server. */
  cubes: CubeDef[];
  /** A fresh report opened from a cube's "New report" starts with this cube selected. */
  initialCube?: string;
  /** Admins may materialize SQL queries into reusable Cube Datasets. */
  isAdmin?: boolean;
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
  // SQL reports open in SQL tab; hand-written MDX opens in Source tab; visual/fresh open in Builder
  const [tab, setTab] = useState<EditorTab>(mode === "sql" ? "sql" : mode === "hand" ? "source" : "builder");
  const [forkRequest, setForkRequest] = useState<SqlForkRequest | null>(null);
  const [builderCubeId, setBuilderCubeId] = useState<string | undefined>(initialCube);

  const onMetaChange = useCallback((patch: Partial<EditorMeta>) => setMeta((m) => ({ ...m, ...patch })), []);
  const onMdxChange = useCallback((next: string) => setMdx(next), []);
  const refresh = useCallback(() => setPreviewKey((k) => k + 1), []);
  const handleForkToSql = useCallback((sqlText: string, chartKind: ChartKind) => {
    setForkRequest({ id: Date.now(), sql: sqlText, chart: chartKind });
    setTab("sql");
  }, []);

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
      setSaveError("Enter a title to save the report.");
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
        setSaveError(data?.error ?? "The report could not be saved.");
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
    if (!window.confirm(`Permanently delete report “${meta.title}”?`)) return;
    try {
      const res = await fetch(`/api/reports/${def.slug}`, { method: "DELETE" });
      if (res.ok) window.location.href = "/reports";
      else setSaveError("The report could not be deleted.");
    } catch { setSaveError("Network error while deleting."); }
  }

  const isSqlMode = useMemo(() => tab === "sql" || sqlReportFromMdx(mdx) !== null, [tab, mdx]);
  const activeCube = useMemo(() => {
    if (isSqlMode) return undefined;
    const id = builderCubeId ?? mdx.match(/\bcube\s*=\s*"([^"]+)"/)?.[1] ?? analysisFromMdx(mdx)?.cube ?? initialCube;
    return id ? cubes.find((c) => c.id === id) : undefined;
  }, [isSqlMode, builderCubeId, mdx, initialCube, cubes]);

  return (
    <div className="report-shell" lang="en">
      <h1 className="sr-only">Report editor: {saved.title}</h1>
      <div className="report-shell-top">
        <div className="report-shell-nav">
          {back && (
            <Link className="back-link" href={back.href}>
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="m15 18-6-6 6-6" />
              </svg>
              {back.label}
            </Link>
          )}
          {activeCube ? (
            <span className="report-shell-cube" title={`Cube: ${activeCube.label}`}>
              <CockpitMarkOutline className="rb-icon cube-mark-anexia" />
              <svg viewBox="0 0 24 24" aria-hidden="true" className="rb-icon cube-mark-netcup">
                <path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16zM3.27 6.96 12 12.01l8.73-5.05M12 22.08V12" />
              </svg>
              <span>{activeCube.label}</span>
            </span>
          ) : isSqlMode ? (
            <span className="report-shell-cube sql-mode-badge" title="ClickHouse SQL Sandbox">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <ellipse cx="12" cy="5" rx="8" ry="3" />
                <path d="M4 5v6c0 1.66 3.58 3 8 3s8-1.34 8-3V5" />
                <path d="M4 11v6c0 1.66 3.58 3 8 3s8-1.34 8-3v-6" />
              </svg>
              <span>ClickHouse SQL</span>
            </span>
          ) : null}
        </div>

        <div className="report-shell-mode" role="tablist" aria-label="Editor view">
          {EDITOR_TABS.map((key, i) => <button key={key} type="button" role="tab" id={`mode-${key}`} aria-controls={`panel-${key}`}
            aria-selected={tab === key} tabIndex={tab === key ? 0 : -1} onClick={() => setTab(key)} onKeyDown={e => {
              const n = EDITOR_TABS.length;
              const next = e.key === "Home" ? 0 : e.key === "End" ? n - 1 : e.key === "ArrowRight" ? (i + 1) % n : e.key === "ArrowLeft" ? (i + n - 1) % n : -1;
              if (next < 0) return;
              e.preventDefault();
              setTab(EDITOR_TABS[next]);
              document.getElementById(`mode-${EDITOR_TABS[next]}`)?.focus();
            }}>{TAB_LABEL[key]}</button>)}
        </div>

        <div className="report-shell-toolbar">
          {tab === "source" && (
            <button className="btn small" type="button" onClick={refresh}>
              Refresh preview
            </button>
          )}
        </div>
      </div>

      {/* The one report header: title/description and the status/actions */}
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
            placeholder="Description (optional)"
            onChange={(e) => onMetaChange({ description: e.target.value })}
          />
        </div>
        <div className="rb-actions">
          <span className={`pill-tag${isDraft ? "" : " good"}`}>{isDraft ? "Draft" : "Published"}</span>
          <span className={`rb-state${saveError ? " err" : dirty ? " pending-save" : ""}`} role="status">
            {saveError ?? (saving ? "Saving…" : dirty ? (isDraft ? "Unsaved changes" : "Unpublished changes") : "Saved")}
          </span>
          {!isDraft && dirty && (
            <button type="button" className="btn small primary" disabled={saving} onClick={() => void save()}>
              Publish changes
            </button>
          )}
          {!isDraft && (
            <a className="btn small" href={`/reports/${def.slug}`}>
              View report
            </a>
          )}
          <button
            type="button"
            className={`btn small${isDraft ? " primary" : ""}`}
            disabled={saving || (isDraft && !mdx.trim())}
            title={isDraft && !mdx.trim() ? "Build a report before publishing." : undefined}
            onClick={() => void save(isDraft ? "published" : "draft")}
          >
            {isDraft ? "Publish" : "Withdraw"}
          </button>
          <button type="button" className="btn small danger" disabled={saving} onClick={() => void remove()}>
            Delete
          </button>
        </div>
      </div>

      <div role="tabpanel" id="panel-builder" aria-labelledby="mode-builder" style={{ display: tab === "builder" ? undefined : "none" }}>
        <ReportBuilder
          def={def}
          cubes={cubes}
          meta={meta}
          onMetaChange={onMetaChange}
          mdx={mdx}
          onMdxChange={onMdxChange}
          onOpenSource={() => setTab("source")}
          onOpenSql={() => setTab("sql")}
          onForkToSql={handleForkToSql}
          onSelectedCubeChange={setBuilderCubeId}
          initialCube={initialCube}
        />
      </div>

      <div role="tabpanel" id="panel-sql" aria-labelledby="mode-sql" style={{ display: tab === "sql" ? undefined : "none" }}>
        <SqlWorkbench
          active={tab === "sql"}
          mdx={mdx}
          reportTitle={meta.title}
          isAdmin={isAdmin}
          forkRequest={forkRequest}
          onMdxChange={onMdxChange}
        />
      </div>

      <div role="tabpanel" id="panel-source" aria-labelledby="mode-source" className="report-shell-pane" style={{ display: tab === "source" ? undefined : "none" }}>
        <ReportEditor
          def={def}
          editableTeams={editableTeams}
          meta={meta}
          onMetaChange={onMetaChange}
          mdx={mdx}
          onMdxChange={onMdxChange}
        />
        <div className="editor-preview report-shell-preview">
          <div className="editor-pane-label">Preview of the saved report</div>
          {tab === "source" && <iframe key={previewKey} src={`/preview/${def.slug}?v=${previewKey}`} title="Preview of the saved report" className="editor-preview-frame" />}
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
