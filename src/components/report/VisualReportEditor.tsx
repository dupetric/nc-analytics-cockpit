"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import type { EditorMeta } from "@/components/report/ReportEditorShell";
import type { EditorReportDef as Def } from "@/lib/report/editor/store";
import { TEAM_LABEL, type Team } from "@/lib/teams";
import {
  CHART_TYPES,
  type ChartType,
  type VisualChartConfig,
  visualConfigError,
} from "@/lib/report/editor/builder/config";
import { visualConfigFromMdx, visualConfigToMdx } from "@/lib/report/editor/builder/mdx";

/** The empty-start chart config for a brand-new (untouched) report: no cube
 * selected, no measures, v1 chart-table default, no per-chart tile yet. It is
 * deliberately NOT a persisted draft – `visualConfigError` keeps every save
 * disabled until the user picks a cube and at least one measure. */
const EMPTY_CONFIG: VisualChartConfig = { cubeId: "", measures: [], rowDim: [], chartType: "table" };

/**
 * WG2 – Visual report editor (Superset/eazyBI-like, minimal v1) – the
 * "Visuell" tab of the unified shell (WG1-A).
 *
 * A config panel (cube → measures → row-group dimension → chart type →
 * optional chart title/description) on the left and a live preview on the
 * right. The chart config is declaratively turned into the WG1 artifact
 * (`visualConfigToMdx`, exactly one allowlisted `<QueryCube … />` tag) and
 * that MDX is persisted as the *report body* through the existing
 * `PUT`/`DELETE /api/reports/[slug]` contract – no new storage format, no new
 * API routes, no chart code here (the preview renders the compiled MDX
 * through the existing QueryCube/EChart path in the `/preview/[slug]`
 * iframe).
 *
 * Shared state (WG1-A): the report-level meta, the MDX body, the
 * live-preview flag and the preview iframe are OWNED by ReportEditorShell and
 * flow in as props (the frozen shared editor contract). A VALID config
 * change additionally pushes its derived MDX into the shared state
 * (`onMdxChange(visualConfigToMdx(next))`), so the "Quelltext" tab follows
 * the visual view live. Invalid selections (where `visualConfigError` is
 * non-null) NEVER touch the shared MDX – the last valid draft stays.
 *
 * Two start modes, decided by the server page:
 * - `fresh` (empty-start): the report is brand-new (empty or untouched starter
 *   body). The initial `VisualChartConfig` is empty (`cubeId: ""`, no
 *   measures), so the builder shows „Cube wählen …" and nothing is persisted
 *   until the user picks a cube and at least one measure (the shared
 *   `visualConfigError` guard keeps every save/publish disabled meanwhile).
 * - default (restore): the stored body is a single buildable `<QueryCube … />`
 *   and the controls are restored from it.
 *
 * Save semantics mirror `ReportEditor.tsx`: drafts are auto-saved debounced and
 * silently for the live preview; publish/withdraw run the existing publish
 * guard server-side and surface its German 422. A control change that would
 * produce an invalid config (`visualConfigError` non-null, e.g. zero measures
 * or no cube yet) is NEVER persisted – the German error is shown inline and
 * the last valid draft stays untouched.
 */
export function VisualReportEditor(props: {
  def: Def;
  editableTeams: Team[];
  /** Mount the empty-start builder for a brand-new/untouched report. */
  fresh?: boolean;
  /** Shared report-level metadata (shell-owned). */
  meta: EditorMeta;
  onMetaChange: (patch: Partial<EditorMeta>) => void;
  /** Shared MDX body (shell-owned) – the last valid derived draft. */
  mdx: string;
  onMdxChange: (next: string) => void;
  /** Shell-owned live-preview flag; gates the debounced silent draft save. */
  live: boolean;
  /** Shell-owned preview identity – reserved by the frozen shared contract. */
  previewKey: number;
  /** Called after a successful save; the shell bumps the preview key. */
  onSaved: () => void;
  /** Shell-owned preview refresh – reserved by the frozen shared contract. */
  onRefresh: () => void;
}) {
  const { def: initial, editableTeams, fresh = false, meta, onMetaChange, mdx, onMdxChange, live, onSaved } = props;

  // UI selections. May transiently be "invalid" (no save then); the source of
  // truth for the persisted report is the last *valid* derived draft (which
  // the shell's shared `mdx` prop mirrors after every valid change).
  // Fresh start ⇒ empty config; otherwise restored from the stored QueryCube.
  const [config, setConfig] = useState<VisualChartConfig | null>(() =>
    fresh ? { ...EMPTY_CONFIG } : visualConfigFromMdx(initial.mdx),
  );

  const [cubes, setCubes] = useState<CubeListEntry[] | null>(null);
  const [cubesError, setCubesError] = useState<string | null>(null);
  const [metadata, setMetadata] = useState<CubeMetadataResponse | null>(null);
  const [metadataError, setMetadataError] = useState<string | null>(null);

  // Baseline of the last persisted state – only used for the dirty dot.
  const [saved, setSaved] = useState<SaveState>({
    title: initial.title,
    description: initial.description ?? "",
    // If the report did not parse as a visual config the component renders
    // the notice instead – keep the raw body defensively.
    mdx: initial.mdx,
    team: initial.team,
    status: initial.status,
  });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<StatusMsg>(null);

  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingRef = useRef<SaveState | null>(null);

  // The visual-mode German labels for the three chart types (segmented control).
  const CHART_TYPE_LABEL: Record<ChartType, string> = { table: "Tabelle", bar: "Balken", line: "Linie" };

  // German inline error for the current config selection, or null when valid.
  const configError = useMemo(() => (config ? visualConfigError(config) : "Keine Konfiguration geladen."), [config]);
  const valid = config !== null && configError === null;

  const isDraft = meta.status === "draft";
  const selectedCube = cubes?.find((c) => c.id === config?.cubeId) ?? null;
  const dirty =
    meta.title !== saved.title ||
    meta.description !== saved.description ||
    meta.team !== saved.team ||
    mdx !== saved.mdx;

  // Replace double quotes in per-chart attribute values so the emitted
  // `<QueryCube title="…"/>` stays a single well-formed attribute (the builder
  // emits unescaped quoted attributes; a `"` would silently break round-trip).
  function sanitizeAttr(value: string): string {
    return value.replace(/"/g, "'");
  }

  /** Update the config selection, validate, and only then schedule a save. */
  function updateConfig(next: VisualChartConfig): void {
    setConfig(next);
    const err = visualConfigError(next);
    if (err) return; // never persist a broken report – keep the last valid draft
    const derived = visualConfigToMdx(next);
    // Keep the shared MDX (and thus the "Quelltext" tab) in lockstep with the
    // valid visual selection. Invalid selections never reach this line.
    onMdxChange(derived);
    const nextSave: SaveState = {
      title: meta.title,
      description: meta.description,
      mdx: derived,
      team: meta.team,
      status: meta.status,
    };
    pendingRef.current = nextSave;
    scheduleLiveSave(nextSave);
  }

  // Live-Vorschau (Entwürfe): speichert nach kurzer Pause automatisch als Entwurf.
  function scheduleLiveSave(next: SaveState): void {
    if (!live || next.status !== "draft") return;
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      debounceRef.current = null;
      pendingRef.current = null;
      void save({ title: next.title, description: next.description, mdx: next.mdx, team: next.team }, "draft", {
        silent: true,
      });
    }, 700);
  }

  async function save(
    patchBody: Pick<SaveState, "title" | "description" | "mdx" | "team"> & Partial<Pick<SaveState, "status">>,
    statusLabel: string,
    opts: { silent?: boolean } = {},
  ): Promise<boolean> {
    setBusy(true);
    if (!opts.silent) setMsg(null);
    try {
      const res = await fetch(`/api/reports/${initial.slug}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: patchBody.title,
          description: patchBody.description || undefined,
          mdx: patchBody.mdx,
          status: patchBody.status,
          team: patchBody.team,
        }),
      });
      const data = (await res.json().catch(() => null)) as { report?: { status?: "draft" | "published" }; error?: string } | null;
      if (!res.ok) {
        if (!opts.silent) setMsg({ kind: "err", text: data?.error ?? "Speichern fehlgeschlagen." });
        return false;
      }
      const nextSaved: SaveState = {
        title: patchBody.title,
        description: patchBody.description,
        mdx: patchBody.mdx,
        team: patchBody.team,
        status: data?.report?.status ?? "draft",
      };
      setSaved(nextSaved);
      // Sync the server-confirmed status back into the shared meta.
      onMetaChange({ status: nextSaved.status });
      onSaved();
      if (!opts.silent) {
        setMsg({ kind: "ok", text: `${statusLabel} · ${new Date().toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" })}` });
      }
      return true;
    } catch {
      if (!opts.silent) setMsg({ kind: "err", text: "Netzwerkfehler beim Speichern." });
      return false;
    } finally {
      setBusy(false);
    }
  }

  // Keep the latest save for the unmount flush without effect dependencies.
  const saveRef = useRef(save);
  saveRef.current = save;

  // Persist a pending (debounced) draft when the editor unmounts, consistent
  // with ReportEditor's "the draft is always saved" guarantee.
  useEffect(() => {
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
      const pending = pendingRef.current;
      pendingRef.current = null;
      if (pending) {
        void saveRef.current(
          { title: pending.title, description: pending.description, mdx: pending.mdx, team: pending.team },
          "draft",
          { silent: true },
        );
      }
    };
  }, []);

  // Cube list for the cube selector.
  useEffect(() => {
    let cancelled = false;
    fetch("/api/cubes")
      .then(async (res) => {
        const data = (await res.json().catch(() => null)) as { cubes?: CubeListEntry[]; error?: string } | null;
        if (cancelled) return;
        if (!res.ok || !data?.cubes) {
          setCubesError(data?.error ?? "Cube-Liste konnte nicht geladen werden.");
          return;
        }
        setCubes(data.cubes);
      })
      .catch(() => {
        if (!cancelled) setCubesError("Cube-Liste konnte nicht geladen werden.");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Dimensions/measures for the selected cube (fresh fetch on cube switch).
  useEffect(() => {
    const cubeId = config?.cubeId;
    if (!cubeId) {
      setMetadata(null);
      setMetadataError(null);
      return;
    }
    let cancelled = false;
    setMetadata(null);
    setMetadataError(null);
    fetch(`/api/cubes/${encodeURIComponent(cubeId)}/metadata`)
      .then(async (res) => {
        const data = (await res.json().catch(() => null)) as CubeMetadataResponse | (null | { error?: string });
        if (cancelled) return;
        if (!res.ok || data === null || typeof data !== "object" || !("dimensions" in (data as CubeMetadataResponse))) {
          const err = (data as { error?: string } | null)?.error ?? "Cube-Metadaten konnten nicht geladen werden.";
          setMetadataError(err);
          return;
        }
        setMetadata(data as CubeMetadataResponse);
      })
      .catch(() => {
        if (!cancelled) setMetadataError("Cube-Metadaten konnten nicht geladen werden.");
      });
    return () => {
      cancelled = true;
    };
  }, [config?.cubeId]);

  function selectCube(cubeId: string): void {
    // Reset measures + row dimension: they are cube-specific. The selection
    // becomes invalid (no measures) until the user picks measures again – the
    // old valid draft stays persisted meanwhile.
    if (!config) return;
    updateConfig({ ...config, cubeId, measures: [], rowDim: [] });
  }

  function toggleMeasure(key: string): void {
    if (!config) return;
    const has = config.measures.includes(key);
    const measures = has ? config.measures.filter((m) => m !== key) : [...config.measures, key];
    updateConfig({ ...config, measures });
  }

  function selectRowDim(dim: string): void {
    if (!config) return;
    updateConfig({ ...config, rowDim: dim ? [dim] : [] });
  }

  function setChartType(chartType: ChartType): void {
    if (!config) return;
    updateConfig({ ...config, chartType });
  }

  function setChartTitle(title: string): void {
    if (!config) return;
    updateConfig({ ...config, title: sanitizeAttr(title) || undefined });
  }

  function setChartDescription(description: string): void {
    if (!config) return;
    updateConfig({ ...config, description: sanitizeAttr(description) || undefined });
  }

  async function publishOrWithdraw(): Promise<void> {
    if (!valid || mdx === "") return;
    const nextStatus = isDraft ? "published" : "draft";
    await save(
      { title: meta.title, description: meta.description, mdx, team: meta.team, status: nextStatus },
      isDraft ? "Veröffentlicht" : "Zurückgezogen",
    );
  }

  async function deleteReport(): Promise<void> {
    if (!window.confirm(`Report „${meta.title}“ wirklich endgültig löschen?`)) return;
    setBusy(true);
    try {
      const res = await fetch(`/api/reports/${initial.slug}`, { method: "DELETE" });
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as { error?: string } | null;
        setMsg({ kind: "err", text: data?.error ?? "Löschen fehlgeschlagen." });
        return;
      }
      window.location.href = "/reports";
    } finally {
      setBusy(false);
    }
  }

  // Defensive: the server page only mounts this editor for visual reports, but
  // guard against a changed/failed restore anyway (never auto-save here).
  if (!config) {
    return (
      <div className="visual-editor">
        <div className="card visual-editor-notice">
          <h3>Dieser Report ist kein visuell erstellter Report.</h3>
          <p className="empty">
            Der visuelle Editor kann diesen Report nicht darstellen. Wechsle in den MDX-Quelltext-Editor, um ihn zu
            bearbeiten.
          </p>
          <Link className="btn small primary" href={`/reports/editor/${initial.slug}`}>
            Zum MDX-Quelltext-Editor
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="visual-editor">
      {/* ── Kopfzeile: Metadaten + Aktionen (wie im MDX-Editor) ───────────── */}
      <div className="editor-head">
        <div className="editor-fields">
          <input
            className="editor-title"
            value={meta.title}
            onChange={(e) => {
              onMetaChange({ title: e.target.value });
              const nextSave: SaveState = { ...meta, title: e.target.value, mdx };
              pendingRef.current = nextSave;
              scheduleLiveSave(nextSave);
            }}
            maxLength={160}
            aria-label="Titel"
            placeholder="Titel des Reports"
          />
          <input
            className="editor-desc"
            value={meta.description}
            onChange={(e) => {
              onMetaChange({ description: e.target.value });
              const nextSave: SaveState = { ...meta, description: e.target.value, mdx };
              pendingRef.current = nextSave;
              scheduleLiveSave(nextSave);
            }}
            maxLength={400}
            aria-label="Beschreibung"
            placeholder="Kurzbeschreibung (optional)"
          />
          <select
            className="editor-team"
            value={meta.team}
            aria-label="Team"
            title="Team, für das dieser Report steht (Daten & Sichtbarkeit)"
            onChange={(e) => onMetaChange({ team: e.target.value as Team })}
          >
            {editableTeams.map((t) => (
              <option key={t} value={t}>
                {TEAM_LABEL[t]}
              </option>
            ))}
          </select>
        </div>
        <div className="editor-status">
          <span className={`badge ${isDraft ? "draft" : "published"}`}>{isDraft ? "Entwurf" : "Veröffentlicht"}</span>
          {dirty && <span className="dirty-dot" title="Ungespeicherte Änderungen" />}
        </div>
        <div className="editor-actions">
          <button
            className="btn small"
            type="button"
            disabled={busy || !valid}
            title={valid ? "Entwurf speichern" : configError ?? undefined}
            onClick={() =>
              void save({ title: meta.title, description: meta.description, mdx, team: meta.team }, isDraft ? "Entwurf gespeichert" : "Gespeichert")
            }
          >
            Speichern
          </button>
          <button
            className="btn small primary"
            type="button"
            disabled={busy || !valid}
            title={valid ? undefined : configError ?? undefined}
            onClick={() => void publishOrWithdraw()}
          >
            {isDraft ? "Veröffentlichen" : "Zurückziehen"}
          </button>
          <button className="btn small danger" type="button" disabled={busy} onClick={() => void deleteReport()}>
            Löschen
          </button>
          <Link className="btn small" href={`/reports/${initial.slug}`}>
            Ansicht
          </Link>
        </div>
      </div>

      {msg && <p className={`save-note ${msg.kind}`}>{msg.text}</p>}

      {/* ── Konfiguration links (Live-Vorschau-Schalter + Preview sind
           shell-eigen; die Vorschau steht rechts neben diesem Panel) ─────── */}
      <div className="visual-editor-layout">
        <div className="visual-editor-config" data-visual-editor>
          <div className="editor-pane-label">Konfiguration</div>
          <div className="visual-editor-config-body">
            {cubesError && <p className="visual-editor-error">{cubesError}</p>}

            <div className="visual-editor-field">
              <label htmlFor="ve-cube">Cube</label>
              <select id="ve-cube" className="visual-editor-select" value={config.cubeId} onChange={(e) => selectCube(e.target.value)}>
                <option value="" disabled>
                  Cube wählen …
                </option>
                {(cubes ?? []).map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.label}
                  </option>
                ))}
              </select>
              {cubes === null ? (
                <p className="visual-editor-hint">Cubes werden geladen …</p>
              ) : cubes?.length === 0 ? (
                <p className="visual-editor-hint">Keine Cubes verfügbar.</p>
              ) : (
                selectedCube?.description && <p className="visual-editor-hint">{selectedCube.description}</p>
              )}
            </div>

            {config.cubeId && (
              <>
                <div className="visual-editor-field">
                  <span className="visual-editor-field-label">Measures</span>
                  {metadataError ? (
                    <p className="visual-editor-error">{metadataError}</p>
                  ) : metadata === null ? (
                    <p className="visual-editor-hint">Metadaten werden geladen …</p>
                  ) : (
                    <div className="visual-editor-measures">
                      {metadata.measures.map((m) => (
                        <label key={m.key}>
                          <input
                            type="checkbox"
                            checked={config.measures.includes(m.key)}
                            onChange={() => toggleMeasure(m.key)}
                          />
                          <span>
                            {m.label}
                            {m.calculated ? <span className="visual-editor-hint"> (berechnet)</span> : null}
                          </span>
                        </label>
                      ))}
                    </div>
                  )}
                </div>

                <div className="visual-editor-field">
                  <label htmlFor="ve-rowdim">Zeilengruppe</label>
                  <select id="ve-rowdim" className="visual-editor-select" value={config.rowDim[0] ?? ""} onChange={(e) => selectRowDim(e.target.value)}>
                    <option value="">keine Zeilengruppe (Gesamt)</option>
                    {(metadata?.dimensions ?? []).map((d) => (
                      <option key={d.key} value={d.key}>
                        {d.label}
                      </option>
                    ))}
                  </select>
                  <p className="visual-editor-hint">Eine Zeilendimension (v1); ohne ergibt sich eine Gesamt-Zeile.</p>
                </div>
              </>
            )}

            <div className="visual-editor-field">
              <span className="visual-editor-field-label">Diagrammtyp</span>
              <div className="visual-editor-charttypes" role="group" aria-label="Diagrammtyp">
                {CHART_TYPES.map((t) => (
                  <button
                    key={t}
                    type="button"
                    aria-pressed={config.chartType === t}
                    className={config.chartType === t ? "active" : undefined}
                    onClick={() => setChartType(t)}
                  >
                    {CHART_TYPE_LABEL[t]}
                  </button>
                ))}
              </div>
            </div>

            <div className="visual-editor-field">
              <label htmlFor="ve-chart-title">Titel des Diagramms (optional)</label>
              <input
                id="ve-chart-title"
                className="visual-editor-input"
                value={config.title ?? ""}
                placeholder="z. B. Offene Tickets nach Alter"
                maxLength={160}
                onChange={(e) => setChartTitle(e.target.value)}
              />
            </div>

            <div className="visual-editor-field">
              <label htmlFor="ve-chart-desc">Beschreibung (optional)</label>
              <input
                id="ve-chart-desc"
                className="visual-editor-input"
                value={config.description ?? ""}
                placeholder="Kurzbeschreibung (optional)"
                maxLength={400}
                onChange={(e) => setChartDescription(e.target.value)}
              />
            </div>

            {/* A fresh empty start shows no red error before a cube is picked –
                the "Kein Cube ausgewählt." reason is still on the disabled
                save buttons as a tooltip. Once a cube is chosen, any remaining
                invalid state (e.g. zero measures) is shown inline. */}
            {configError && config.cubeId !== "" && <p className="visual-editor-error">{configError}</p>}
          </div>
        </div>
      </div>
    </div>
  );
}

type SaveState = {
  title: string;
  description: string;
  mdx: string;
  team: Team;
  status: "draft" | "published";
};

type StatusMsg = { kind: "ok" | "err"; text: string } | null;

type CubeListEntry = {
  id: string;
  label: string;
  description: string;
  dimensions: string[];
  measures: string[];
};

type CubeDimensionInfo = { key: string; label: string; members?: string[]; memberLabels?: Record<string, string> };
type CubeMeasureInfo = { key: string; label: string; aggregate?: string; decimals?: number; calculated?: string };
type CubeMetadataResponse = {
  id: string;
  label: string;
  description: string;
  dimensions: CubeDimensionInfo[];
  measures: CubeMeasureInfo[];
};
