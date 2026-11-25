"use client";

import {
  DndContext,
  DragOverlay,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import { useEffect, useRef, useState } from "react";
import { ChartIcon } from "@/components/report/ChartIcon";
import { CubeView } from "@/components/report/CubeView";
import { fmt } from "@/components/format";
import { getCube, registerCubes } from "@/lib/cube/cubes";
import type { CubeResult, CubeResultColumn } from "@/lib/cube/engine";
import type { CalculatedMeasure, CubeQuery } from "@/lib/cube/query";
import type { CubeDef, CubeDimension } from "@/lib/cube/schema";
import {
  analysisError,
  analysisFromMdx,
  analysisToMdx,
  CHART_KINDS,
  CHART_LABEL,
  type Analysis,
  type ChartKind,
} from "@/lib/report/editor/builder/spec";
import type { EditorReportDef, ReportStatus } from "@/lib/report/editor/store";
import type { Team } from "@/lib/teams";
import { downloadCsv } from "./csv";
import {
  AvailableTile,
  DropZone,
  ListDrop,
  MeasuresTile,
  Switch,
  TileGhost,
  TimeGroupTile,
  ZoneTile,
  type DragData,
  type DropData,
} from "./DimensionTile";
import { DimensionTree, TimeLevelRow } from "./DimensionTree";
import { FormulaDialog } from "./FormulaDialog";
import { HeaderMenu, type MenuTarget } from "./HeaderMenu";
import { Icon } from "./icons";
import { applyHeaderAction, columnMarks, deleteCalculated, reorderMeasure, saveCalculated, toggleMeasure } from "./measures";
import {
  EMPTY,
  TEMPLATES,
  isRefusal,
  isStarter,
  moveDimension,
  pageDims,
  sameAnalysis,
  selection,
  setMembers,
  toggleBranch,
  toggleMember,
  type Hierarchies,
  type HierNode,
  type Members,
  type Refusal,
  type Zone,
} from "./model";
import { MeasuresPanel } from "./MeasuresPanel";
import { MembersPanel } from "./MembersPanel";
import { PageFilterButton } from "./PageFilterButton";
import { useHistory } from "./useHistory";

/**
 * The report builder ("Baukasten"): the eazyBI-style zone editor.
 *
 * The unused dimensions span the top of the page; "Page filters" (dropdowns
 * limiting the whole report) and "Rows" (up to two dimensions) sit on the
 * left, "Columns" (one dimension plus the fixed "Measures" tile) directly
 * above the result. The cube is not chosen here – the Reports page sets it
 * ("New report" under a cube). Dimensions are dragged between the zones and
 * the list of unused dimensions; measures and members are chosen in the
 * panels the tiles open, and the headers of the result table offer ordering,
 * top/bottom, row filters and calc columns.
 *
 * The whole report is one query: every interaction is a change of it (the rules
 * live in `model.ts` and `measures.ts`). The shared MDX body stores it as a
 * single `<QueryCube … />` tag, so the "Quelltext" tab always shows the same
 * report. The result below is computed live on the server with the author's
 * rights; drafts save themselves.
 *
 * The shell's contract is frozen: `meta` and `mdx` are owned by the editor
 * shell, this component passes them on and writes the body through
 * `onMdxChange`.
 */

type Meta = { title: string; description: string; team: Team; status: ReportStatus };
type Saved = { title: string; description: string; team: Team; mdx: string };
/** The panel below the zones: the measures of the report or the members of a zone tile. */
type Panel = { kind: "measures" } | { kind: "dim"; zone: Zone; key: string };

export function ReportBuilder({
  def,
  cubes,
  meta,
  onMetaChange,
  mdx,
  onMdxChange,
  onSaved,
  onOpenSource,
  initialCube,
}: {
  def: EditorReportDef;
  /** All data areas, loaded on the server (built-in and from "Datenmodell"). */
  cubes: CubeDef[];
  meta: Meta;
  onMetaChange: (patch: Partial<Meta>) => void;
  /** Shared report body (owned by the editor shell, also edited in "Quelltext"). */
  mdx: string;
  onMdxChange: (next: string) => void;
  onSaved: () => void;
  onOpenSource: () => void;
  /** A fresh report opened from a cube's "New report" starts with this cube selected. */
  initialCube?: string;
}) {
  // The browser has its own cube registry: fill it before the report body is read
  const registered = useRef(false);
  if (!registered.current) {
    registerCubes(cubes.filter((c) => !["eingang", "tickets", "mitarbeiter"].includes(c.id)));
    registered.current = true;
  }

  // The whole report, with undo and redo; null = a hand-written report
  // the builder cannot show
  const hist = useHistory<Analysis | null>(() => {
    const parsed = analysisFromMdx(def.mdx);
    if (parsed) return parsed;
    if (!isStarter(def.mdx)) return null;
    // opened from a cube's "New report": that cube is already selected
    if (initialCube && cubes.some((c) => c.id === initialCube)) return { ...EMPTY, cube: initialCube };
    return EMPTY;
  }, sameAnalysis);
  const histReset = hist.reset;
  const analysis = hist.value;
  const [chartChosen, setChartChosen] = useState(() => analysisFromMdx(def.mdx) !== null);
  const chartChosenRef = useRef(chartChosen);
  chartChosenRef.current = chartChosen;

  const [search, setSearch] = useState("");
  const [members, setMembersState] = useState<Members>({});
  const [hierarchies, setHierarchies] = useState<Hierarchies>({});
  /** The dimension whose element tree is open in the list (null = none). */
  const [openDim, setOpenDim] = useState<string | null>(null);
  /** The consolidated time levels tree is open in the list. */
  const [timeTree, setTimeTree] = useState(false);
  /** The time level whose own tree is open in the levels tree (null = none). */
  const [openLevel, setOpenLevel] = useState<string | null>(null);
  const [result, setResult] = useState<{ result: CubeResult; source?: string; sourceLabel?: string } | null>(null);
  const [queryError, setQueryError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [dragging, setDragging] = useState<DragData | null>(null);
  const [hint, setHint] = useState<string | null>(null);
  const [panel, setPanel] = useState<Panel | null>(null);
  const [menu, setMenu] = useState<MenuTarget | null>(null);
  const [formula, setFormula] = useState<{ editing?: CalculatedMeasure } | null>(null);

  const [saved, setSaved] = useState<Saved>({ title: def.title, description: def.description ?? "", team: def.team, mdx: def.mdx });
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));
  const cube = analysis?.cube ? getCube(analysis.cube) : undefined;
  const error = analysis && analysis.cube ? analysisError(analysis) : null;
  const valid = !!analysis && !!cube && error === null;

  // Keep the shared body in step with every valid change, so "Quelltext" shows the same report
  const emitted = useRef(def.mdx);
  useEffect(() => {
    if (!valid || !analysis) return;
    const next = analysisToMdx(analysis);
    if (next !== emitted.current) {
      emitted.current = next;
      onMdxChange(next);
    }
  }, [analysis, valid, onMdxChange]);

  // The body was changed in "Quelltext": show that report here. A report loaded
  // from outside is not an editing step, so the history starts over.
  useEffect(() => {
    if (mdx === emitted.current) return;
    emitted.current = mdx;
    const parsed = analysisFromMdx(mdx);
    histReset(parsed ?? (isStarter(mdx) ? EMPTY : null));
    setChartChosen(parsed !== null);
  }, [mdx, histReset]);

  // Members and the time hierarchies: for the panels, the tiles' summaries,
  // the page filters and the element tree of the dimension list
  useEffect(() => {
    if (!cube) return;
    let stale = false;
    fetch(`/api/cubes/${encodeURIComponent(cube.id)}/members`)
      .then((r) => (r.ok ? r.json() : { members: {}, hierarchies: {} }))
      .then((d: { members?: Members; hierarchies?: Hierarchies }) => {
        if (stale) return;
        setMembersState(d.members ?? {});
        setHierarchies(d.hierarchies ?? {});
      })
      .catch(() => {
        if (stale) return;
        setMembersState({});
        setHierarchies({});
      });
    return () => {
      stale = true;
    };
  }, [cube]);

  // Live result: runs on the server shortly after every change
  const queryKey = valid && analysis ? JSON.stringify([analysis.cube, analysis.query]) : "";
  useEffect(() => {
    if (!queryKey || !analysis) {
      setResult(null);
      setQueryError(null);
      return;
    }
    let stale = false;
    setLoading(true);
    const timer = window.setTimeout(() => {
      fetch("/api/cubes/query", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cube: analysis.cube, query: analysis.query }),
      })
        .then(
          async (r) =>
            ({ ok: r.ok, data: (await r.json().catch(() => null)) as { result?: CubeResult; source?: string; sourceLabel?: string; error?: string } | null }),
        )
        .then(({ ok, data }) => {
          if (stale) return;
          if (ok && data?.result) {
            setResult({ result: data.result, source: data.source, sourceLabel: data.sourceLabel });
            setQueryError(null);
          } else {
            setResult(null);
            setQueryError(data?.error ?? "Die Auswertung konnte nicht berechnet werden.");
          }
        })
        .catch(() => !stale && setQueryError("Netzwerkfehler – die Auswertung konnte nicht geladen werden."))
        .finally(() => !stale && setLoading(false));
    }, 200);
    return () => {
      stale = true;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- queryKey covers analysis
  }, [queryKey]);

  // A panel stays open only while its tile is in the zone it was opened in
  useEffect(() => {
    if (!panel) return;
    if (!analysis) {
      setPanel(null);
      return;
    }
    if (panel.kind === "dim") {
      const inZone = panel.zone === "pages" ? analysis.query.pages ?? [] : analysis.query[panel.zone];
      if (!inZone.includes(panel.key)) setPanel(null);
    }
  }, [panel, analysis]);

  // ── Saving ────────────────────────────────────────────────────────────────
  const dirty = meta.title !== saved.title || meta.description !== saved.description || meta.team !== saved.team || mdx !== saved.mdx;
  const isDraft = meta.status === "draft";

  async function save(status?: ReportStatus): Promise<boolean> {
    if (!meta.title.trim()) {
      setSaveError("Der Report braucht einen Titel.");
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
        setSaveError(data?.error ?? "Speichern fehlgeschlagen.");
        return false;
      }
      setSaved(body);
      onMetaChange({ status: data?.report?.status ?? meta.status });
      onSaved();
      return true;
    } catch {
      setSaveError("Netzwerkfehler beim Speichern.");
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
    if (!window.confirm(`Report „${meta.title}“ endgültig löschen?`)) return;
    const res = await fetch(`/api/reports/${def.slug}`, { method: "DELETE" });
    if (res.ok) window.location.href = "/reports";
    else setSaveError("Löschen fehlgeschlagen.");
  }

  // ── Changing the analysis ─────────────────────────────────────────────────
  function flash(text: string) {
    setHint(text);
    window.setTimeout(() => setHint((h) => (h === text ? null : h)), 3500);
  }

  /** A change is the next query, or a `Refusal` shown as a hint. */
  function apply(next: CubeQuery | Refusal) {
    if (isRefusal(next)) {
      flash(next.refused);
      return;
    }
    const a = hist.latest();
    if (!a || !a.cube) return;
    const c = getCube(a.cube);
    if (!c) return;
    hist.set({ ...a, query: next, chart: chartChosenRef.current ? a.chart : autoChart(next, c) });
  }

  /** A change of the analysis that is not the query (chart, title). */
  function setPart(patch: Partial<Pick<Analysis, "chart" | "title">>) {
    const a = hist.latest();
    if (!a) return;
    hist.set({ ...a, ...patch });
  }

  function applyTemplate(t: (typeof TEMPLATES)[number]) {
    hist.set({ ...t.analysis, title: t.title });
    setChartChosen(true);
    if (!meta.title.trim() || meta.title === "Neuer Report") onMetaChange({ title: t.title });
  }

  /** A sensible chart for the fields, as long as the author has not picked one. */
  function autoChart(query: CubeQuery, c: CubeDef): ChartKind {
    if (query.rows.length === 0) return query.columns.length ? "bar" : "kpi";
    const first = c.dimensions.find((d) => d.key === query.rows[0]);
    if (query.columns.length) return first?.kind === "time" ? "line" : "stacked";
    return first?.kind === "time" ? "line" : "bar";
  }

  function onDragStart(e: DragStartEvent) {
    setDragging((e.active.data.current as DragData | undefined) ?? null);
  }

  function onDragEnd(e: DragEndEvent) {
    setDragging(null);
    const data = e.active.data.current as DragData | undefined;
    const over = e.over?.data.current as DropData | undefined;
    if (!data || !analysis) return;
    const q = analysis.query;
    if (data.type === "measure") {
      // a measure takes the position of the measure it was dropped on
      if (over?.type === "measure" && over.key !== data.key) apply(reorderMeasure(q, data.key, over.key));
      return;
    }
    if (over?.type === "zone") apply(moveDimension(q, data.key, data.from, over.zone, over.target));
  }

  // ── Rendering ─────────────────────────────────────────────────────────────
  const header = (
    <div className="rb-bar">
      <div className="rb-titles">
        <input
          className="rb-title"
          value={meta.title}
          maxLength={160}
          aria-label="Titel des Reports"
          placeholder="Titel des Reports"
          onChange={(e) => onMetaChange({ title: e.target.value })}
        />
        <input
          className="rb-desc"
          value={meta.description}
          maxLength={400}
          aria-label="Beschreibung"
          placeholder="Beschreibung hinzufügen (optional)"
          onChange={(e) => onMetaChange({ description: e.target.value })}
        />
      </div>
      <div className="rb-actions">
        <span className={`rb-state${saveError ? " err" : ""}`} role="status">
          {saveError ?? (saving ? "Speichert …" : dirty ? (isDraft ? "Ungespeicherte Änderungen" : "Änderungen noch nicht veröffentlicht") : "Gespeichert")}
        </span>
        {!isDraft && <span className="badge published">Veröffentlicht</span>}
        {!isDraft && dirty && (
          <button type="button" className="btn small" disabled={saving || !valid} onClick={() => void save()}>
            Änderungen veröffentlichen
          </button>
        )}
        {!isDraft && (
          <a className="btn small ghost" href={`/reports/${def.slug}`}>
            Ansehen
          </a>
        )}
        <button
          type="button"
          className={`btn small${isDraft ? "" : " ghost"}`}
          disabled={saving || (isDraft && !valid)}
          title={isDraft && !valid ? "Erst eine Auswertung zusammenstellen" : undefined}
          onClick={() => void save(isDraft ? "published" : "draft")}
        >
          {isDraft ? "Veröffentlichen" : "Zurückziehen"}
        </button>
        <button type="button" className="btn small ghost danger" disabled={saving} onClick={() => void remove()}>
          Löschen
        </button>
      </div>
    </div>
  );

  if (!analysis) {
    return (
      <div className="rb">
        {header}
        <div className="card rb-notice">
          <h3>Dieser Report ist im Quelltext geschrieben</h3>
          <p className="empty">
            Er enthält mehrere Bausteine oder eigenen Text und lässt sich deshalb nicht im Baukasten bearbeiten. Du kannst ihn im Quelltext
            weiter pflegen oder hier mit einer neuen Auswertung beginnen (der bisherige Inhalt wird dann ersetzt).
          </p>
          <div className="rb-notice-actions">
            <button type="button" className="btn small" onClick={onOpenSource}>
              Im Quelltext bearbeiten
            </button>
            <button
              type="button"
              className="btn small ghost"
              onClick={() => {
                if (window.confirm("Den bisherigen Inhalt durch eine neue Auswertung ersetzen?")) {
                  hist.reset(EMPTY);
                  setChartChosen(false);
                }
              }}
            >
              Neu im Baukasten beginnen
            </button>
          </div>
        </div>
      </div>
    );
  }

  const q = analysis.query;
  const dimOf = (k: string): CubeDimension | undefined => cube?.dimensions.find((d) => d.key === k);
  const measureLabel = (k: string) => cube?.measures.find((m) => m.key === k)?.label ?? q.calculated?.find((c) => c.key === k)?.label ?? k;
  const dragDim = dragging?.type === "dim";
  const needle = search.trim().toLowerCase();
  const match = (f: { label: string; description?: string }) => !needle || f.label.toLowerCase().includes(needle) || (f.description ?? "").toLowerCase().includes(needle);
  // a dimension is "available" while it is in no zone at all
  const usedDims = new Set([...q.rows, ...q.columns, ...(q.pages ?? [])]);
  // The time levels are ONE dimension in the list ("Zeit"): the group tile
  // stands for them, the levels only appear in the zones (rows, columns,
  // page filters) and in the consolidated levels tree below the row
  const timeHead = (cube?.dimensions ?? []).find((d) => d.levels?.length);
  const timeLevels: CubeDimension[] = timeHead
    ? (timeHead.levels ?? []).map((l) => dimOf(l.key)).filter((d): d is CubeDimension => !!d)
    : [];
  const levelSet = new Set(timeLevels.map((d) => d.key));
  const levelFree = timeLevels.filter((d) => !usedDims.has(d.key));
  // a click or drag on the group tile puts the week on the rows, if the week is
  // still free; otherwise the coarsest free level
  const levelDefault = levelFree.find((d) => d.key === "Zeit") ?? levelFree[0];
  const timeTileShown = !!timeHead && levelFree.length > 0 && (!needle || (timeHead.group ?? "Zeit").toLowerCase().includes(needle) || timeLevels.some(match));
  const available = (cube?.dimensions ?? []).filter((d) => !usedDims.has(d.key) && !levelSet.has(d.key) && match(d));

  /** The member selection in short ("A, B" or "A +2"), if there is one. */
  const summaryOf = (k: string): string | undefined => {
    const sel = selection(q, k);
    if (sel.length === 0) return undefined;
    const all = members[k] ?? [];
    const names = sel.map((m) => all.find((x) => x.key === m)?.label ?? m);
    return names.length <= 2 ? names.join(", ") : `${names[0]} +${names.length - 1}`;
  };

  /** The member selection of the whole time group in short, if any level has one. */
  const groupSummary = (() => {
    const names: string[] = [];
    for (const l of timeLevels) {
      const all = members[l.key] ?? [];
      for (const m of selection(q, l.key)) names.push(all.find((x) => x.key === m)?.label ?? m);
    }
    if (names.length === 0) return undefined;
    return names.length <= 2 ? names.join(", ") : `${names[0]} +${names.length - 1}`;
  })();

  // the open tree stays open only while its dimension is still in the list
  const openKey = openDim && available.some((d) => d.key === openDim) ? openDim : null;
  const openDef = openKey ? dimOf(openKey) : undefined;
  // the consolidated levels tree stays open only while the group tile is shown
  const timeTreeOpen = timeTree && timeTileShown;

  /**
   * The elements of a dimension as a tree: the hierarchy the cube provides
   * (years → months → weeks → days), otherwise the flat member list. Undefined
   * while the members are being loaded.
   */
  const treeOf = (d: CubeDimension): HierNode[] | undefined => {
    const h = hierarchies[d.key];
    if (h?.length) return h;
    const ms = members[d.key];
    return ms ? ms.map((m) => ({ key: m.key, label: m.label })) : undefined;
  };
  const openTree = openDef ? treeOf(openDef) : undefined;

  const zoneTile = (zone: Zone, k: string) => {
    const d = dimOf(k);
    if (!d) return null;
    const open = panel?.kind === "dim" && panel.zone === zone && panel.key === k;
    return (
      <ZoneTile
        key={k}
        zone={zone}
        dim={d}
        summary={summaryOf(k)}
        expanded={open}
        onToggle={() => setPanel(open ? null : { kind: "dim", zone, key: k })}
        onRemove={() => apply(moveDimension(q, k, zone, "list"))}
      />
    );
  };

  // "Time ago" is only a question when the last row dimension is a time one
  const timeAgo = !!cube && q.rows.length > 0 && cube.dimensions.find((d) => d.key === q.rows[q.rows.length - 1])?.kind === "time";
  const sortMark = q.sort ? { key: q.sort.by, member: q.sort.member, dir: q.sort.dir } : undefined;
  const table = {
    onMeasureHeader: (column: CubeResultColumn, anchor: DOMRect) => setMenu({ kind: "column", column, anchor }),
    onRowMember: (dimIndex: number, memberKey: string, memberLabel: string, anchor: DOMRect) => {
      const r = result?.result;
      if (!r) return;
      setMenu({ kind: "member", dim: r.rowDimKeys[dimIndex], dimLabel: r.rowDims[dimIndex], member: memberKey, memberLabel, anchor });
    },
    sortMark,
    marks: columnMarks(q),
  };

  return (
    <DndContext sensors={sensors} onDragStart={onDragStart} onDragEnd={onDragEnd} onDragCancel={() => setDragging(null)}>
      <div className="rb">
        {header}
        <div className={`rb-body${cube ? "" : " solo"}`}>
          {/* ── Top: the unused dimensions, full width ────────────────────── */}
          <div className="rb-dims" aria-label="Dimensions">
            <div className="rb-label">Dimensions</div>
            {cube && (
              <p className="rb-origin">
                Quelle: <b>{cube.source?.label ?? "–"}</b> ·{" "}
                <a className="linkbtn" href={`/data/${cube.id}`} target="_blank" rel="noreferrer">
                  Zuordnung ansehen
                </a>
              </p>
            )}
            <input
              className="eb-input eb-dimsearch"
              type="search"
              value={search}
              placeholder="Dimensions durchsuchen …"
              aria-label="Dimensions durchsuchen"
              onChange={(e) => setSearch(e.target.value)}
            />
            <div className="rb-fieldlist">
              <ListDrop accepts={dragDim}>
                {timeTileShown && timeHead && levelDefault && (
                  <TimeGroupTile
                    key="zeit-gruppe"
                    label={timeHead.group ?? "Zeit"}
                    sub={timeLevels.map((d) => d.label).join(" · ")}
                    summary={groupSummary}
                    defaultKey={levelDefault.key}
                    expanded={timeTreeOpen}
                    onAdd={() => apply(moveDimension(q, levelDefault.key, "list", "rows"))}
                    onToggle={() => setTimeTree((v) => !v)}
                  />
                )}
                {available.map((d) => (
                  <AvailableTile
                    key={d.key}
                    dim={d}
                    summary={summaryOf(d.key)}
                    expanded={openKey === d.key}
                    onAdd={() => apply(moveDimension(q, d.key, "list", "rows"))}
                    onToggle={() => setOpenDim(openKey === d.key ? null : d.key)}
                  />
                ))}
                {available.length === 0 && !timeTileShown && (
                  <span className="eb-muted">{cube ? "Alle Dimensionen sind in einem Bereich." : "Für diesen Report ist noch kein Cube ausgewählt."}</span>
                )}
              </ListDrop>
              {timeTreeOpen && timeHead && (
                <div className="rb-dimtree">
                  <div className="rb-dimtree-head">
                    <b>{timeHead.group ?? "Zeit"}</b>
                    <span className="eb-muted">Ebenen der Zeit-Dimension</span>
                    <button type="button" className="linkbtn" onClick={() => setTimeTree(false)}>
                      Schließen
                    </button>
                  </div>
                  {timeLevels.map((l) => (
                    <TimeLevelRow
                      key={l.key}
                      dim={l}
                      nodes={treeOf(l)}
                      selected={selection(q, l.key)}
                      inZone={usedDims.has(l.key)}
                      open={openLevel === l.key}
                      onToggleOpen={() => setOpenLevel(openLevel === l.key ? null : l.key)}
                      onToggleAll={() => apply(toggleBranch(q, l.key, { key: l.key, label: l.label, children: treeOf(l) ?? [] }))}
                      onToggleMember={(k) => apply(toggleMember(q, l.key, k))}
                      onToggleBranch={(n) => apply(toggleBranch(q, l.key, n))}
                      onAddToRows={() => apply(moveDimension(q, l.key, "list", "rows"))}
                    />
                  ))}
                </div>
              )}
              {openKey && openDef && (
                <div className="rb-dimtree">
                  <div className="rb-dimtree-head">
                    <b>{openDef.label}</b>
                    <button type="button" className="linkbtn" onClick={() => setOpenDim(null)}>
                      Schließen
                    </button>
                  </div>
                  {openTree === undefined ? (
                    <span className="eb-tree-hint eb-muted">Elemente werden geladen …</span>
                  ) : openTree.length === 0 ? (
                    <span className="eb-tree-hint eb-muted">Für diese Dimension gibt es keine Werte.</span>
                  ) : (
                    <DimensionTree
                      nodes={openTree}
                      selected={selection(q, openKey)}
                      onToggleMember={(k) => apply(toggleMember(q, openKey, k))}
                      onToggleBranch={(n) => apply(toggleBranch(q, openKey, n))}
                    />
                  )}
                </div>
              )}
            </div>
          </div>

          {/* ── Left: page filters and rows – where the cube picker used to be */}
          {cube && (
            <aside className="rb-side" aria-label="Page filters und Zeilen">
              <DropZone zone="pages" label="Page filters" accepts={dragDim}>
                {(q.pages ?? []).map((k) => zoneTile("pages", k))}
              </DropZone>
              <DropZone
                zone="rows"
                label="Rows"
                hint={q.rows.length === 0 ? "Dimension hierher ziehen (max. 2)" : undefined}
                accepts={dragDim}
                extra={
                  q.rows.length > 0 ? (
                    <Switch
                      label="Nonempty"
                      title="Zeilen ohne Daten ausblenden"
                      checked={!q.showEmpty}
                      onChange={(v) => apply({ ...q, showEmpty: v ? undefined : true })}
                    />
                  ) : undefined
                }
              >
                {q.rows.map((k) => zoneTile("rows", k))}
              </DropZone>
            </aside>
          )}

          {/* ── Right: zones, panels, display, result ──────────────────────── */}
          <section className="rb-main">
            {!cube ? (
              <div className="rb-start">
                <h3>Womit möchtest du beginnen?</h3>
                <p className="empty">Starte mit einer Vorlage und passe sie an – der Cube wird auf der Reports-Seite über „New report“ unter dem jeweiligen Cube festgelegt.</p>
                <div className="rb-templates">
                  {TEMPLATES.map((t) => (
                    <button key={t.title} type="button" className="rb-template" onClick={() => applyTemplate(t)}>
                      <ChartIcon kind={t.analysis.chart} />
                      <b>{t.title}</b>
                      <small>{t.text}</small>
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <>
                <DropZone
                  zone="columns"
                  label="Columns"
                  accepts={dragDim}
                  extra={
                    q.columns.length > 0 ? (
                      <Switch
                        label="Total"
                        title="Summenspalte für die Kreuztabelle"
                        checked={!!q.totalColumn}
                        onChange={(v) => apply({ ...q, totalColumn: v ? true : undefined })}
                      />
                    ) : undefined
                  }
                >
                  <MeasuresTile count={q.measures.length} expanded={panel?.kind === "measures"} onToggle={() => setPanel(panel?.kind === "measures" ? null : { kind: "measures" })} />
                  {q.columns.map((k) => zoneTile("columns", k))}
                </DropZone>

                {panel &&
                  cube &&
                  (panel.kind === "measures" ? (
                    <MeasuresPanel
                      cube={cube}
                      query={q}
                      dragging={dragging?.type === "measure"}
                      onToggle={(k) => apply(toggleMeasure(q, k))}
                      onReorder={(k, t) => apply(reorderMeasure(q, k, t))}
                      onDefine={() => setFormula({})}
                      onEdit={(k) => {
                        const m = (q.calculated ?? []).find((c) => c.key === k);
                        if (m) setFormula({ editing: m });
                      }}
                    />
                  ) : (
                    (() => {
                      const d = dimOf(panel.key);
                      if (!d) return null;
                      return (
                        <MembersPanel
                          dim={d}
                          zone={panel.zone}
                          members={members[panel.key]}
                          selected={selection(q, panel.key)}
                          inPages={(q.pages ?? []).includes(panel.key)}
                          canMoveTo={panel.zone === "rows" ? ["columns"] : panel.zone === "columns" ? ["rows"] : ["rows", "columns"]}
                          onChange={(next) => apply(setMembers(q, panel.key, next))}
                          onAddPage={() => apply(moveDimension(q, panel.key, "list", "pages"))}
                          onMove={(to) => apply(moveDimension(q, panel.key, panel.zone, to))}
                        />
                      );
                    })()
                  ))}

                {hint && (
                  <p className="rb-hint" role="status">
                    {hint}
                  </p>
                )}

                <div className="eb-toolbar">
                  <span className="eb-undo">
                    <button type="button" className="eb-iconbtn" title="Rückgängig" aria-label="Rückgängig" disabled={!hist.canUndo} onClick={hist.undo}>
                      <Icon name="undo" />
                    </button>
                    <button type="button" className="eb-iconbtn" title="Wiederholen" aria-label="Wiederholen" disabled={!hist.canRedo} onClick={hist.redo}>
                      <Icon name="redo" />
                    </button>
                  </span>
                  <div className="rb-kinds" role="radiogroup" aria-label="Darstellung">
                    {CHART_KINDS.map((k) => (
                      <button
                        key={k}
                        type="button"
                        role="radio"
                        aria-checked={analysis.chart === k}
                        title={CHART_LABEL[k]}
                        onClick={() => {
                          setChartChosen(true);
                          setPart({ chart: k });
                        }}
                      >
                        <ChartIcon kind={k} />
                        <span>{CHART_LABEL[k]}</span>
                      </button>
                    ))}
                  </div>
                  <span className="eb-toolbar-actions">
                    <button
                      type="button"
                      className="btn small ghost eb-csv"
                      title="Das Ergebnis als CSV (für Excel) herunterladen"
                      disabled={!result}
                      onClick={() => result && downloadCsv(meta.title, result.result)}
                    >
                      <Icon name="export" /> CSV
                    </button>
                  </span>
                </div>

                <div className="card rb-result" data-loading={loading || undefined}>
                  <input
                    className="rb-result-title"
                    value={analysis.title ?? ""}
                    maxLength={120}
                    placeholder={cube.label}
                    aria-label="Überschrift der Auswertung"
                    onChange={(e) => setPart({ title: e.target.value })}
                  />
                  {/* the page filters of the query, above the result */}
                  {valid &&
                    pageDims(q).length > 0 && (
                      <div className="eb-pages">
                        {pageDims(q).map((k) => {
                          const d = dimOf(k);
                          return d ? (
                            <PageFilterButton
                              key={k}
                              dim={d}
                              members={members[k]}
                              selected={selection(q, k)}
                              onChange={(next) => apply(setMembers(q, k, next))}
                            />
                          ) : null;
                        })}
                      </div>
                    )}
                  {!valid ? (
                    <div className="rb-placeholder">
                      <b>{error}</b>
                      <span>
                        Öffne die „Measures“-Kachel in „Columns“ und wähle eine Kennzahl, oder ziehe eine Dimension in „Rows“ – die Auswahl wird unten live berechnet.
                      </span>
                    </div>
                  ) : queryError ? (
                    <div className="rb-placeholder err">
                      <b>{queryError}</b>
                    </div>
                  ) : result ? (
                    <>
                      <CubeView result={result.result} chart={analysis.chart} height={340} {...table} />
                      <div className="src-note">
                        {fmt(result.result.rows.length)} {result.result.rows.length === 1 ? "Zeile" : "Zeilen"}
                        {result.sourceLabel ? ` · Quelle: ${result.sourceLabel}` : ""}
                        {result.source === "sample" ? " (Beispieldaten)" : ""}
                      </div>
                    </>
                  ) : (
                    <div className="rb-placeholder">
                      <span>Wird berechnet …</span>
                    </div>
                  )}
                </div>
              </>
            )}
          </section>
        </div>
      </div>

      <DragOverlay dropAnimation={null}>
        {dragging && <TileGhost label={dragging.type === "measure" ? measureLabel(dragging.key) : dimOf(dragging.key)?.label ?? dragging.key} />}
      </DragOverlay>

      {menu &&
        cube && (
          <HeaderMenu
            target={menu}
            query={q}
            timeAgo={timeAgo}
            known={menu.kind === "member" ? members[menu.dim] : undefined}
            onAction={(action) => apply(applyHeaderAction(q, action))}
            onClose={() => setMenu(null)}
          />
        )}
      {formula &&
        cube && (
          <FormulaDialog
            cube={cube}
            calculated={q.calculated ?? []}
            editing={formula.editing}
            onSave={(m) => {
              const r = saveCalculated(q, cube, m);
              apply(r);
              if (!isRefusal(r)) setFormula(null);
            }}
            onDelete={(key) => {
              const r = deleteCalculated(q, cube, key);
              if (isRefusal(r)) return r.refused;
              apply(r);
              setFormula(null);
              return null;
            }}
            onClose={() => setFormula(null)}
          />
        )}
    </DndContext>
  );
}
