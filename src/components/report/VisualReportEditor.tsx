"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  DndContext,
  DragOverlay,
  MouseSensor,
  closestCenter,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import { SortableContext, arrayMove, rectSortingStrategy, useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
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
import { starterMdx } from "@/lib/report/editor/blocks";

/** The empty-start chart config for a brand-new (untouched) report: no cube
 * selected, no measures, v1 chart-table default, no per-chart tile yet. It is
 * deliberately NOT a persisted draft – `visualConfigError` keeps every save
 * disabled until the user picks a cube and at least one measure. */
const EMPTY_CONFIG: VisualChartConfig = { cubeId: "", measures: [], rowDim: [], chartType: "table" };

/** Stable drop-zone identifiers (dnd-kit `useDroppable` ids). */
const VALUES_ZONE_ID = "zone:values";
const ROWS_ZONE_ID = "zone:rows";

/**
 * closestCenter alone never reports "no drop target": it always returns the
 * nearest droppable, so dropping a chip outside every zone would still resolve
 * to the nearest zone and the `if (!over)` removal branches in
 * `handleDragEnd` ("Herausziehen = entfernen") would never fire.
 * This wrapper only considers droppables the dragged chip actually overlaps;
 * with none overlapping it returns [] (→ event.over === null).
 */
const zoneCollisionDetection: CollisionDetection = ({ collisionRect, droppableRects, droppableContainers, ...rest }) => {
  const overlapping = droppableContainers.filter((container) => {
    const rect = droppableRects.get(container.id);
    if (!rect) return false;
    return (
      collisionRect.left < rect.right &&
      collisionRect.right > rect.left &&
      collisionRect.top < rect.bottom &&
      collisionRect.bottom > rect.top
    );
  });
  if (overlapping.length === 0) return [];
  return closestCenter({ ...rest, collisionRect, droppableRects, droppableContainers: overlapping });
};

/**
 * Structural equality of two visual configs (WG3 resync no-op check).
 * Order-sensitive: the measure order maps to the MDX projection.
 */
function sameVisualConfig(a: VisualChartConfig, b: VisualChartConfig): boolean {
  if (a.cubeId !== b.cubeId || a.chartType !== b.chartType) return false;
  if (a.title !== b.title || a.description !== b.description) return false;
  if (a.measures.length !== b.measures.length || a.rowDim.length !== b.rowDim.length) return false;
  return a.measures.every((k, i) => k === b.measures[i]) && a.rowDim.every((k, i) => k === b.rowDim[i]);
}

/**
 * WG2 – Visual report editor (Superset/eazyBI-like, minimal v1) – the
 * "Visuell" tab of the unified shell (WG1-A).
 *
 * A config panel on the left and a live preview on the right (shell-owned).
 * The config panel holds the cube select, a DnD field panel (the chosen
 * cube's "Dimensionen" + "Measures") with the two drop zones "Werte"
 * (ordered measures) and "Zeilen" (v1: at most one row dimension), the chart
 * type (Tabelle/Balken/Linie) and the optional chart title/description.
 *
 * DnD semantics (eazyBI/Superset-style): dropping a field chip into a zone
 * adds/sets it; dragging a zone chip OUT of the zone (drop outside) removes
 * it; dragging inside "Werte" reorders the measures (the order maps to the
 * MDX projection). Every drop/remove/reorder routes through `updateConfig`
 * (the frozen validate → derive MDX → `onMdxChange` → debounced silent-save
 * pipeline) – the DnD handlers never touch config + MDX separately.
 *
 * DnD scope (binding for WG3): the `DndContext` wraps EXACTLY the
 * field-panel + drop-zones subtree (the `.visual-editor-dnd` block) – not
 * the shell, not the editor head, not the cube select, not the chart-type
 * control, not the title/description inputs. `MouseSensor` with a 5 px
 * activation distance, so plain clicks (e.g. in inputs) never start a drag;
 * while the shell shows the "Quelltext" tab this whole subtree is
 * `display:none` and therefore inert.
 *
 * The chart config is declaratively turned into the WG1 artifact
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
 *
 * WG3 – round-trip resync / view primacy: the MDX source is the PRIMARY
 * artifact. A resync effect reacts to EXTERNAL changes of the shared `mdx`
 * prop (edits from the "Quelltext" tab) only:
 * - incoming mdx === `visualConfigToMdx(current)` → this editor's own
 *   visual→MDX sync, not an external edit → no-op (feedback-loop guard);
 * - `fresh` and the body is still the starter/empty body (same predicate as
 *   the server page) → the empty builder is preserved (no notice);
 * - otherwise `visualConfigFromMdx(mdx)` non-null → the parsed config is
 *   adopted (directly `setConfig`, never `updateConfig`: the resynced mdx is
 *   the saved truth, so the local `saved` baseline is refreshed with it –
 *   no phantom dirty dot, no redundant save) and the stale pending
 *   visual-side save is dropped;
 * - `visualConfigFromMdx(mdx)` null → `setConfig(null)` → the MDX view is
 *   primary and the notice (with the same-page "Quelltext" tab hint) shows;
 *   it lifts again as soon as the body is a single reconstructible
 *   `<QueryCube … />` again.
 * Mount is a no-op in all three start modes (the initial config is derived
 * from the very same mdx, or the body is starter/empty).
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

  // DnD: the chip currently being dragged (rendered in the DragOverlay) and
  // the transient German hint shown when a second, different row dimension
  // is rejected (v1: at most one).
  const [activeDrag, setActiveDrag] = useState<ActiveDrag | null>(null);
  const [rowDropHint, setRowDropHint] = useState<string | null>(null);

  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingRef = useRef<SaveState | null>(null);
  const rowHintTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Mouse only, with a 5 px activation distance so plain clicks (inputs,
  // selects, the chart-type buttons) never start a drag.
  const sensors = useSensors(useSensor(MouseSensor, { activationConstraint: { distance: 5 } }));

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

  // Latest config/meta for the WG3 resync effect, so its dependency list can
  // stay [mdx, fresh] (react to the shared body only – meta edits must not
  // trigger a resync, e.g. typing the title must never re-adopt a config).
  const configRef = useRef(config);
  configRef.current = config;
  const metaRef = useRef(meta);
  metaRef.current = meta;

  // Persist a pending (debounced) draft when the editor unmounts, consistent
  // with ReportEditor's "the draft is always saved" guarantee.
  useEffect(() => {
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
      if (rowHintTimer.current) clearTimeout(rowHintTimer.current);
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

  // ── WG3 round-trip resync: the MDX source is the primary artifact. ────────
  // Reacts to EXTERNAL changes of the shared `mdx` prop (edits from the
  // "Quelltext" tab). On mount this is a no-op in all three start modes:
  // restored ⇒ the initial config was parsed from exactly this mdx; fresh ⇒
  // the body is still starter/empty (guarded below); hand ⇒ the initial
  // config is null and stays null.
  useEffect(() => {
    const current = configRef.current;
    // 1) Feedback-loop guard: the incoming mdx is this editor's own output
    //    for the current config (visual edit → onMdxChange echo) → not an
    //    external edit → no-op. Only comparable while the config is valid –
    //    an invalid config never produced an mdx, and `visualConfigToMdx`
    //    would throw for one (e.g. zero measures).
    if (current !== null && visualConfigError(current) === null && mdx === visualConfigToMdx(current)) return;
    // 2) Fresh start: while the body is still the untouched starter/empty
    //    body the empty builder is preserved (no notice) – the same
    //    predicate the server page uses to decide `fresh`.
    if (fresh && (mdx.trim().length === 0 || mdx.trim() === starterMdx().trim())) return;
    // 3) Resync from the (externally changed) shared body. The shared body
    //    moved on, so a pending visual-side save is now stale (its mdx was
    //    superseded by the source edit) – cancel it first so it cannot
    //    clobber the new body when it fires or on the unmount flush.
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    pendingRef.current = null;
    const resynced = visualConfigFromMdx(mdx);
    if (resynced === null) {
      // The body is no longer a single reconstructible <QueryCube … />: the
      // MDX view is primary, the notice render takes over.
      if (current !== null) setConfig(null);
      return;
    }
    if (current !== null && sameVisualConfig(resynced, current)) return; // no-op (see effect comment)
    // Adopt the parsed config. Deliberately NOT via `updateConfig` (that
    // would re-push the same mdx and re-schedule a redundant save): the
    // resynced mdx is the saved truth (it came from the saved/just-saved
    // source), so refresh the local `saved` baseline too – no phantom dirty
    // dot, no auto-save loop.
    setConfig(resynced);
    const m = metaRef.current;
    setSaved({ title: m.title, description: m.description, mdx, team: m.team, status: m.status });
  }, [mdx, fresh]);

  function selectCube(cubeId: string): void {
    // Reset measures + row dimension: they are cube-specific. The selection
    // becomes invalid (no measures) until the user picks measures again – the
    // old valid draft stays persisted meanwhile.
    if (!config) return;
    updateConfig({ ...config, cubeId, measures: [], rowDim: [] });
  }

  // ── DnD (eazyBI/Superset-style) ────────────────────────────────────────────
  // Drop zones: "Werte" (ordered measures) + "Zeilen" (v1: at most one row
  // dimension). The drag data carries the field's kind, key, label and origin
  // ("panel" = field panel chip, "values"/"rows" = zone chip).

  function showRowHint(message: string): void {
    setRowDropHint(message);
    if (rowHintTimer.current) clearTimeout(rowHintTimer.current);
    rowHintTimer.current = setTimeout(() => {
      rowHintTimer.current = null;
      setRowDropHint(null);
    }, 4000);
  }

  function handleDragStart(event: DragStartEvent): void {
    const data = event.active.data.current as DragItemData | undefined;
    if (!data) return;
    setRowDropHint(null);
    setActiveDrag({ kind: data.kind, label: data.label, calculated: data.calculated });
  }

  function handleDragCancel(): void {
    setActiveDrag(null);
  }

  function handleDragEnd(event: DragEndEvent): void {
    const data = event.active.data.current as DragItemData | undefined;
    setActiveDrag(null);
    if (!data || !config) return;
    const over = event.over;

    if (data.kind === "measure") {
      if (data.from === "values") {
        if (!over) {
          // Dragged out of the zone = remove the measure.
          updateConfig({ ...config, measures: config.measures.filter((key) => key !== data.key) });
          return;
        }
        if (over.id === VALUES_ZONE_ID) return; // dropped onto the zone background: order unchanged
        const overData = over.data.current as DragItemData | undefined;
        if (overData && overData.kind === "measure" && overData.from === "values") {
          // Reorder inside "Werte" – the order maps to the MDX projection.
          const oldIndex = config.measures.indexOf(data.key);
          const newIndex = config.measures.indexOf(overData.key);
          if (oldIndex !== -1 && newIndex !== -1 && oldIndex !== newIndex) {
            updateConfig({ ...config, measures: arrayMove(config.measures, oldIndex, newIndex) });
          }
        }
        return;
      }
      // Measure chip from the field panel: add to "Werte" (no duplicates);
      // dropping on a zone chip inserts it at that chip's position.
      if (!over) return; // dropped outside any zone: nothing to do
      if (over.id === VALUES_ZONE_ID) {
        addMeasure(data.key);
        return;
      }
      const overData = over.data.current as DragItemData | undefined;
      if (overData && overData.kind === "measure" && overData.from === "values") {
        insertMeasureBefore(data.key, overData.key);
      }
      return;
    }

    // Dimension
    if (data.from === "rows") {
      if (!over) {
        // Dragged out of the zone = remove the row dimension.
        updateConfig({ ...config, rowDim: [] });
      }
      return; // v1 has at most one row dimension → nothing to reorder
    }
    // Dimension chip from the field panel: only "Zeilen" accepts it.
    if (!over) return;
    const overData = over.data.current as DragItemData | undefined;
    const overRowsZone = over.id === ROWS_ZONE_ID || (overData !== undefined && overData.kind === "dimension" && overData.from === "rows");
    if (!overRowsZone) return; // a dimension dropped elsewhere is a no-op
    if (config.rowDim.includes(data.key)) return; // already set
    if (config.rowDim.length >= 1) {
      // v1: at most one row dimension – a second, DIFFERENT dimension is
      // rejected (same German message as `visualConfigError`).
      showRowHint("Höchstens eine Zeilendimension wird unterstützt.");
      return;
    }
    updateConfig({ ...config, rowDim: [data.key] });
  }

  function addMeasure(key: string): void {
    if (!config || config.measures.includes(key)) return; // no duplicates
    updateConfig({ ...config, measures: [...config.measures, key] });
  }

  function insertMeasureBefore(key: string, beforeKey: string): void {
    if (!config || config.measures.includes(key)) return; // no duplicates
    const index = config.measures.indexOf(beforeKey);
    if (index === -1) return;
    const measures = [...config.measures];
    measures.splice(index, 0, key);
    updateConfig({ ...config, measures });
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

  // WG3 view primacy: the shared MDX body is the primary artifact. When it is
  // not a single reconstructible <QueryCube … /> (initial restore failed OR
  // the "Quelltext" tab was edited into a non-reconstructible body) the
  // resync effect leaves the config null and this notice takes over – the
  // "Quelltext" tab on THIS page is the editor for such reports (same-page
  // tab hint, no cross-page navigation, no new prop). The notice lifts again
  // as soon as the body is a single reconstructible <QueryCube … /> again.
  if (!config) {
    return (
      <div className="visual-editor">
        <div className="card visual-editor-notice">
          <h3>Dieser Report ist kein visuell erstellter Report.</h3>
          <p className="empty">
            Der visuelle Editor kann diesen Report nicht darstellen. Wechsle in den Tab „Quelltext“, um den Report zu
            bearbeiten.
          </p>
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

            {/* DnD field panel + drop zones. The DndContext wraps EXACTLY
                this subtree (WG3 binding): nothing outside it is
                draggable/droppable. */}
            {config.cubeId && (
              <DndContext
                sensors={sensors}
                collisionDetection={zoneCollisionDetection}
                onDragStart={handleDragStart}
                onDragEnd={handleDragEnd}
                onDragCancel={handleDragCancel}
              >
                <div className="visual-editor-dnd">
                  {/* Feld-Panel: Dimensionen + Measures des gewählten Cubes. */}
                  <div className="visual-editor-dnd-panel">
                    {metadataError ? (
                      <p className="visual-editor-error">{metadataError}</p>
                    ) : (
                      <>
                        <div className="visual-editor-field">
                          <span className="visual-editor-field-label">Dimensionen</span>
                          {metadata === null ? (
                            <p className="visual-editor-hint">Metadaten werden geladen …</p>
                          ) : metadata.dimensions.length === 0 ? (
                            <p className="visual-editor-hint">Keine Dimensionen für diesen Cube.</p>
                          ) : (
                            <div className="visual-editor-dnd-chips">
                              {metadata.dimensions.map((d) => (
                                <PanelFieldChip key={d.key} kind="dimension" fieldKey={d.key} label={d.label} />
                              ))}
                            </div>
                          )}
                        </div>
                        <div className="visual-editor-field">
                          <span className="visual-editor-field-label">Measures</span>
                          {metadata === null ? (
                            <p className="visual-editor-hint">Metadaten werden geladen …</p>
                          ) : metadata.measures.length === 0 ? (
                            <p className="visual-editor-hint">Keine Measures für diesen Cube.</p>
                          ) : (
                            <div className="visual-editor-dnd-chips">
                              {metadata.measures.map((m) => (
                                <PanelFieldChip key={m.key} kind="measure" fieldKey={m.key} label={m.label} calculated={!!m.calculated} />
                              ))}
                            </div>
                          )}
                        </div>
                      </>
                    )}
                  </div>

                  {/* Drop-Zonen: „Werte“ (geordnete Measures) + „Zeilen“ (v1: max. 1 Dimension). */}
                  <div className="visual-editor-dnd-zones">
                    <div className="visual-editor-field">
                      <span className="visual-editor-field-label">Werte</span>
                      <ValuesDropZone config={config} metadata={metadata} />
                    </div>
                    <div className="visual-editor-field">
                      <span className="visual-editor-field-label">Zeilen</span>
                      <RowsDropZone config={config} metadata={metadata} />
                      {rowDropHint && <p className="visual-editor-error">{rowDropHint}</p>}
                      <p className="visual-editor-hint">Eine Zeilendimension (v1); ohne ergibt sich eine Gesamt-Zeile.</p>
                    </div>
                  </div>
                </div>
                <DragOverlay dropAnimation={null}>
                  {activeDrag ? (
                    <span className="visual-editor-dnd-chip visual-editor-dnd-chip-overlay">
                      {activeDrag.label}
                      {activeDrag.calculated ? <span className="visual-editor-dnd-chip-note"> (berechnet)</span> : null}
                    </span>
                  ) : null}
                </DragOverlay>
              </DndContext>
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

/** Drag payload carried in dnd-kit `data.current` of every draggable chip. */
type DragItemData = {
  kind: "dimension" | "measure";
  /** The cube's field key (declared on the cube; base or calculated). */
  key: string;
  /** Display label (the cube's German label; falls back to the key). */
  label: string;
  /** True for calculated measures (rendered as " (berechnet)"). */
  calculated: boolean;
  /** Origin: the field panel chip or one of the two drop zones. */
  from: "panel" | "values" | "rows";
};

/** Minimal drag description for the DragOverlay chip. */
type ActiveDrag = {
  kind: "dimension" | "measure";
  label: string;
  calculated: boolean;
};

/**
 * Draggable chip in the field panel (Dimensionen / Measures sections).
 * Rendered inside the DndContext; dropping it into "Werte"/"Zeilen" adds the
 * field (handled in `handleDragEnd`).
 */
function PanelFieldChip({ kind, fieldKey, label, calculated = false }: { kind: "dimension" | "measure"; fieldKey: string; label: string; calculated?: boolean }) {
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: `panel:${kind}:${fieldKey}`,
    data: { kind, key: fieldKey, label, calculated, from: "panel" } satisfies DragItemData,
  });
  return (
    <span
      ref={setNodeRef}
      {...attributes}
      {...listeners}
      className={
        `visual-editor-dnd-chip visual-editor-dnd-panel-chip ${kind === "dimension" ? "dimension" : "measure"}` +
        (isDragging ? " dragging" : "")
      }
      title={kind === "dimension" ? "Nach „Zeilen“ ziehen" : "Nach „Werte“ ziehen"}
    >
      {label}
      {calculated ? <span className="visual-editor-dnd-chip-note"> (berechnet)</span> : null}
    </span>
  );
}

/**
 * Sortable chip inside a drop zone (values: reorderable measures; rows: the
 * single row dimension). Dragging it out of the zone (drop outside) removes
 * it from the config.
 */
function ZoneChip({
  id,
  kind,
  fieldKey,
  from,
  label,
  calculated,
}: {
  id: string;
  kind: "dimension" | "measure";
  fieldKey: string;
  from: "values" | "rows";
  label: string;
  calculated: boolean;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id,
    data: { kind, key: fieldKey, label, calculated, from } satisfies DragItemData,
  });
  return (
    <span
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      {...attributes}
      {...listeners}
      className={
        `visual-editor-dnd-chip visual-editor-dnd-zone-chip ${kind === "dimension" ? "dimension" : "measure"}` +
        (isDragging ? " dragging" : "")
      }
      title="Herausziehen = entfernen"
    >
      {label}
      {calculated ? <span className="visual-editor-dnd-chip-note"> (berechnet)</span> : null}
    </span>
  );
}

/**
 * "Werte" drop zone: droppable container for measure chips + sortable list of
 * the ordered `config.measures`. Empty state: „Feld hierher ziehen …".
 */
function ValuesDropZone({ config, metadata }: { config: VisualChartConfig; metadata: CubeMetadataResponse | null }) {
  const { setNodeRef, isOver } = useDroppable({ id: VALUES_ZONE_ID, data: { zone: "values" } });
  return (
    <div ref={setNodeRef} className={isOver ? "visual-editor-dnd-zone active" : "visual-editor-dnd-zone"} aria-label="Werte">
      <SortableContext items={config.measures.map((key) => `value:${key}`)} strategy={rectSortingStrategy}>
        {config.measures.length === 0 ? (
          <p className="visual-editor-dnd-zone-empty">Feld hierher ziehen …</p>
        ) : (
          config.measures.map((key) => {
            const info = metadata?.measures.find((m) => m.key === key);
            return (
              <ZoneChip
                key={key}
                id={`value:${key}`}
                kind="measure"
                fieldKey={key}
                from="values"
                label={info?.label ?? key}
                calculated={!!info?.calculated}
              />
            );
          })
        )}
      </SortableContext>
    </div>
  );
}

/**
 * "Zeilen" drop zone (v1: at most one row dimension). Dropping a dimension
 * sets/replaces `config.rowDim` (a second, different dimension is rejected by
 * the parent with the v1 German hint); dragging the chip out removes it.
 */
function RowsDropZone({ config, metadata }: { config: VisualChartConfig; metadata: CubeMetadataResponse | null }) {
  const { setNodeRef, isOver } = useDroppable({ id: ROWS_ZONE_ID, data: { zone: "rows" } });
  const rowKey = config.rowDim[0] ?? null;
  const rowInfo = rowKey ? metadata?.dimensions.find((d) => d.key === rowKey) : undefined;
  return (
    <div ref={setNodeRef} className={isOver ? "visual-editor-dnd-zone active" : "visual-editor-dnd-zone"} aria-label="Zeilen">
      <SortableContext items={rowKey ? [`row:${rowKey}`] : []} strategy={rectSortingStrategy}>
        {rowKey ? (
          <ZoneChip
            id={`row:${rowKey}`}
            kind="dimension"
            fieldKey={rowKey}
            from="rows"
            label={rowInfo?.label ?? rowKey}
            calculated={false}
          />
        ) : (
          <p className="visual-editor-dnd-zone-empty">Feld hierher ziehen …</p>
        )}
      </SortableContext>
    </div>
  );
}
