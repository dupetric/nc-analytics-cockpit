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
import { cubeColumnKey, CubeView } from "@/components/report/CubeView";
import { fmt } from "@/components/format";
import { getCube, registerCubes } from "@/lib/cube/cubes";
import type { DrillThroughCell } from "@/lib/cube/drillthrough";
import type { CubeResult, CubeResultColumn, CubeResultRow } from "@/lib/cube/engine";
import type { CalculatedMeasure, CalculatedMember, CubeQuery } from "@/lib/cube/query";
import type { CubeDef, CubeDimension } from "@/lib/cube/schema";
import {
  analysisError,
  analysisFromMdx,
  analysisToMdx,
  CHART_KINDS,
  CHART_LABEL,
  cleanSeriesStyles,
  hasAxisOptions,
  SERIES_COLORS,
  type Analysis,
  type ChartKind,
  type SeriesColor,
  type SeriesStyle,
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
import { DrillThroughDialog } from "./DrillThroughDialog";
import { FormulaDialog } from "./FormulaDialog";
import { HeaderMenu, type MenuTarget } from "./HeaderMenu";
import { Icon } from "./icons";
import { MemberFormulaDialog } from "./MemberFormulaDialog";
import {
  applyHeaderAction,
  columnMarks,
  deleteCalculated,
  deleteCalculatedMember,
  reorderMeasure,
  saveCalculated,
  saveCalculatedMember,
  toggleMeasure,
} from "./measures";
import {
  EMPTY,
  TEMPLATES,
  isRefusal,
  isStarter,
  dropTarget,
  moveDimension,
  moveDimensions,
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
  type Place,
  type Zone,
} from "./model";
import { MeasuresPanel } from "./MeasuresPanel";
import { PageFilterButton } from "./PageFilterButton";
import { Popover, useDropdown } from "./Popover";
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
/** The panel below the zones: the measures of the report or the members of a zone tile. */
type Panel = { kind: "measures" } | { kind: "dim"; zone: Zone; key: string } | { kind: "group"; zone: Zone; head: string };
/** The chart kinds shown as buttons in the toolbar; the rest open behind "Weitere". */
const MAIN_CHART_KINDS: ChartKind[] = ["table", "bar", "line", "pie"];

export function ReportBuilder({
  def,
  cubes,
  meta,
  onMetaChange,
  mdx,
  onMdxChange,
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
  /** The dimension with levels (key of its first level) whose levels tree is open in the list (null = none). */
  const [groupTree, setGroupTree] = useState<string | null>(null);
  /** The level whose own tree is open in the levels tree (null = none). */
  const [openLevel, setOpenLevel] = useState<string | null>(null);
  const [result, setResult] = useState<{ result: CubeResult; source?: string; sourceLabel?: string } | null>(null);
  const [queryError, setQueryError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [dragging, setDragging] = useState<DragData | null>(null);
  const [hint, setHint] = useState<string | null>(null);
  const [panel, setPanel] = useState<Panel | null>(null);
  /** Where the opened dimension tile is: its members open in a popover right below it. */
  const [dimAnchor, setDimAnchor] = useState<DOMRect | null>(null);
  const [menu, setMenu] = useState<MenuTarget | null>(null);
  const [formula, setFormula] = useState<{ editing?: CalculatedMeasure } | null>(null);
  const [memberFormula, setMemberFormula] = useState<{ dim: CubeDimension; editing?: CalculatedMember } | null>(null);
  const [drillThrough, setDrillThrough] = useState<{ cell: DrillThroughCell; title: string } | null>(null);
  /** The "Diagramm-Optionen" menu: data labels and the axes of the chart. */
  const chartOpts = useDropdown();
  // eazyBI: a click on a legend entry opens the settings of that series
  const [seriesMenu, setSeriesMenu] = useState<{ key: string; anchor: DOMRect } | null>(null);
  /** The "Weitere" dropdown: the chart kinds that are not shown as buttons. */
  const moreKinds = useDropdown();
  /** Focus mode: the result is maximized (icon button, Escape leaves it). Not saved. */
  const [maximized, setMaximized] = useState(false);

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
            setQueryError(data?.error ?? "The report could not be computed.");
          }
        })
        .catch(() => !stale && setQueryError("Network error – the report could not be loaded."))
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
    if (panel.kind === "dim" || panel.kind === "group") {
      const inZone = panel.zone === "pages" ? analysis.query.pages ?? [] : analysis.query[panel.zone];
      // the tile of a dimension with levels is there while one of its levels is
      const keys = panel.kind === "dim" ? [panel.key] : (cube?.dimensions.find((d) => d.key === panel.head)?.levels ?? []).map((l) => l.key);
      if (!keys.some((k) => inZone.includes(k))) setPanel(null);
    }
  }, [panel, analysis, cube]);

  // Escape leaves the maximized result view
  useEffect(() => {
    if (!maximized) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMaximized(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [maximized]);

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

  /** A change of the analysis that is not the query (chart, title, description, chart options). */
  function setPart(patch: Partial<Pick<Analysis, "chart" | "title" | "description" | "labels" | "axis" | "series">>) {
    const a = hist.latest();
    if (!a) return;
    const next = { ...a, ...patch };
    // an axis with nothing set is the same as no axis at all
    if (next.axis !== undefined && !hasAxisOptions(next.axis)) delete next.axis;
    if (next.series === undefined) delete next.series;
    hist.set(next);
  }

  /** Color or value axis of one series (legend entry), by column key. */
  function setSeries(key: string, patch: SeriesStyle) {
    const a = hist.latest();
    if (!a) return;
    setPart({ series: cleanSeriesStyles({ ...a.series, [key]: { ...a.series?.[key], ...patch } }) });
  }

  function applyTemplate(t: (typeof TEMPLATES)[number]) {
    // the template names the report (below), not the chart: the report shows its name once
    hist.set({ ...t.analysis });
    setChartChosen(true);
    // "Neuer Report" is the default title of drafts created before 2026-11-30
    if (!meta.title.trim() || meta.title === "New report" || meta.title === "Neuer Report") onMetaChange({ title: t.title });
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
    if (over?.type !== "zone") return;
    // the tile of a dimension with levels moves with all its levels, and a drop
    // on such a tile never lands between its levels
    const keys = data.keys ?? [data.key];
    let target = over.target;
    if (target !== undefined && over.zone !== "list") {
      const list = over.zone === "pages" ? q.pages ?? [] : q[over.zone];
      const levelKeys = (cube?.dimensions.find((d) => d.levels?.some((l) => l.key === target))?.levels ?? []).map((l) => l.key);
      const tileKeys = list.filter((k) => levelKeys.includes(k));
      if (tileKeys.length > 1) target = dropTarget(list, keys, data.from, over.zone, tileKeys);
    }
    apply(moveDimensions(q, keys, data.from, over.zone, target));
  }

  // ── Rendering ─────────────────────────────────────────────────────────────
  if (!analysis) {
    return (
      <div className="rb">
        <div className="card rb-notice">
          <h3>This report is written in the source</h3>
          <p className="empty">
            It contains several blocks or its own text and therefore cannot be edited in the builder. You can continue editing it in the source
            or start a new report here (the current content will then be replaced).
          </p>
          <div className="rb-notice-actions">
            <button type="button" className="btn small" onClick={onOpenSource}>
              Edit in the source
            </button>
            <button
              type="button"
              className="btn small"
              onClick={() => {
                if (window.confirm("Replace the current content with a new report?")) {
                  hist.reset(EMPTY);
                  setChartChosen(false);
                }
              }}
            >
              Start fresh in the builder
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
  // A dimension with levels is ONE entry in the list: the time levels ("Zeit")
  // and the fields mapped under one dimension name ("Person" → First name,
  // Last name). The group tile stands for them, the levels only appear in the
  // zones (rows, columns, page filters) and in the levels tree below the row
  const groups = (cube?.dimensions ?? [])
    .filter((d) => d.levels?.length)
    .map((head) => {
      const levels = (head.levels ?? []).map((l) => dimOf(l.key)).filter((d): d is CubeDimension => !!d);
      const free = levels.filter((d) => !usedDims.has(d.key));
      const label = head.group ?? "Zeit";
      // a click or drag on the group tile puts the week on the rows, if the week
      // is still free; otherwise the first free level
      const first = free.find((d) => d.key === "Zeit") ?? free[0];
      const shown = free.length > 0 && (!needle || label.toLowerCase().includes(needle) || levels.some(match));
      return { head, label, levels, first, shown };
    });
  const levelSet = new Set(groups.flatMap((g) => g.levels.map((d) => d.key)));
  /** The dimension with levels a key is a level of, if any. */
  const groupOfKey = (k: string) => groups.find((g) => g.levels.some((l) => l.key === k));
  const zoneKeys = (zone: Zone): string[] => (zone === "pages" ? q.pages ?? [] : q[zone]);
  /**
   * The tiles of a zone. A dimension with levels ("Person", "Zeit") is ONE tile
   * per zone, wherever it is: it carries the name of the dimension and stands for
   * all its levels in that zone. Putting "Person" on the rows must not turn the
   * tile into "Firstname", and opening it shows its levels, not the members of one.
   */
  const zoneItems = (zone: Zone): ({ kind: "dim"; key: string } | { kind: "group"; group: (typeof groups)[number]; keys: string[] })[] => {
    const keys = zoneKeys(zone);
    const done = new Set<string>();
    const items: ReturnType<typeof zoneItems> = [];
    for (const k of keys) {
      const g = groupOfKey(k);
      if (!g) items.push({ kind: "dim", key: k });
      else if (!done.has(g.head.key)) {
        done.add(g.head.key);
        items.push({ kind: "group", group: g, keys: keys.filter((x) => g.levels.some((l) => l.key === x)) });
      }
    }
    return items;
  };
  /** The label under the pointer while a dimension tile is dragged: the name of the dimension, never of a level. */
  const dragLabel = (key: string): string => groupOfKey(key)?.label ?? dimOf(key)?.label ?? key;
  const anyGroupShown = groups.some((g) => g.shown);
  const available = (cube?.dimensions ?? []).filter((d) => !usedDims.has(d.key) && !levelSet.has(d.key) && match(d));

  /** The member selection in short ("A, B" or "A +2"), if there is one. */
  const summaryOf = (k: string): string | undefined => {
    const sel = selection(q, k);
    if (sel.length === 0) return undefined;
    const all = members[k] ?? [];
    const names = sel.map((m) => all.find((x) => x.key === m)?.label ?? m);
    return names.length <= 2 ? names.join(", ") : `${names[0]} +${names.length - 1}`;
  };

  /** The member selection of a whole dimension with levels in short, if any level has one. */
  const groupSummary = (levels: CubeDimension[]) => {
    const names: string[] = [];
    for (const l of levels) {
      const all = members[l.key] ?? [];
      for (const m of selection(q, l.key)) names.push(all.find((x) => x.key === m)?.label ?? m);
    }
    if (names.length === 0) return undefined;
    return names.length <= 2 ? names.join(", ") : `${names[0]} +${names.length - 1}`;
  };

  // the open tree stays open only while its dimension is still in the list
  const openKey = openDim && available.some((d) => d.key === openDim) ? openDim : null;
  const openDef = openKey ? dimOf(openKey) : undefined;
  // a levels tree stays open only while its group tile is shown
  const openGroup = groups.find((g) => g.shown && g.head.key === groupTree);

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
  /**
   * The members of one opened dimension as a tree, with its name and "Close" on
   * top: the same block under "Dimensions" and inside a zone, so a dimension opens
   * the same way wherever it is. `actions` adds the zone moves of a zone tile.
   */
  const memberTree = (d: CubeDimension, onClose: () => void, actions?: React.ReactNode) => {
    const tree = treeOf(d);
    const dimCalcs = (q.calculatedMembers ?? []).filter((cm) => cm.dim === d.key);
    return (
      <div className="rb-dimtree">
        <div className="rb-dimtree-head">
          <b>{d.label}</b>
          <span className="eb-muted">{selection(q, d.key).length === 0 ? "All members" : `${selection(q, d.key).length} selected`}</span>
          <button type="button" className="linkbtn" onClick={onClose}>
            Close
          </button>
        </div>
        {tree === undefined ? (
          <span className="eb-tree-hint eb-muted">Loading members…</span>
        ) : tree.length === 0 ? (
          <span className="eb-tree-hint eb-muted">This dimension has no values.</span>
        ) : (
          <DimensionTree
            nodes={tree}
            selected={selection(q, d.key)}
            onToggleMember={(k) => apply(toggleMember(q, d.key, k))}
            onToggleBranch={(n) => apply(toggleBranch(q, d.key, n))}
          />
        )}
        <div className="rb-dimtree-calcs">
          {dimCalcs.map((cm) => (
            <span key={cm.key} className="eb-chip-pair">
              <button
                type="button"
                className="eb-chip"
                aria-pressed={selection(q, d.key).includes(cm.key)}
                title={cm.expr ? `= ${cm.expr}` : `Aggregate(${(cm.members ?? []).join(", ")})`}
                onClick={() => apply(toggleMember(q, d.key, cm.key))}
              >
                {cm.label}
                <span className="eb-chip-calc">=</span>
              </button>
              <button
                type="button"
                className="linkbtn"
                aria-label={`Edit ${cm.label}`}
                onClick={() => {
                  onClose();
                  setMemberFormula({ dim: d, editing: cm });
                }}
              >
                edit
              </button>
            </span>
          ))}
          <button
            type="button"
            className="linkbtn"
            onClick={() => {
              onClose();
              setMemberFormula({ dim: d });
            }}
          >
            + Calculated member
          </button>
        </div>
        {actions && <div className="rb-dimtree-foot">{actions}</div>}
      </div>
    );
  };

  const ZONE_NAME: Record<Zone, string> = { pages: "Page filters", rows: "Rows", columns: "Columns" };

  /**
   * One dimension tile is open at a time, wherever it is (Dimensions, Page filters,
   * Rows, Columns): its members open in the same compact popover below the tile.
   */
  const closeDimPop = () => {
    setOpenDim(null);
    setGroupTree(null);
    setPanel((p) => (p?.kind === "dim" || p?.kind === "group" ? null : p));
    setDimAnchor(null);
  };
  const openDimPop = (anchor: DOMRect, open: () => void) => {
    closeDimPop();
    setDimAnchor(anchor);
    open();
  };

  /** The members of an opened zone tile, with the moves to the other zones. */
  const zonePanel = (zone: Zone) => {
    if (panel?.kind !== "dim" || panel.zone !== zone) return undefined;
    const d = dimOf(panel.key);
    if (!d) return undefined;
    const moves: Zone[] = zone === "rows" ? ["columns"] : zone === "columns" ? ["rows"] : ["rows", "columns"];
    const inPages = (q.pages ?? []).includes(d.key);
    return memberTree(
      d,
      closeDimPop,
      <>
        {moves.map((to) => (
          <button key={to} type="button" className="linkbtn" title={`Move ${d.label} from “${ZONE_NAME[zone]}” to “${ZONE_NAME[to]}”`} onClick={() => apply(moveDimension(q, d.key, zone, to))}>
            Move to {ZONE_NAME[to]}
          </button>
        ))}
        {!inPages && (
          <button type="button" className="linkbtn" title="Also show as a page filter above the result" onClick={() => apply(moveDimension(q, d.key, "list", "pages"))}>
            Add to page filters
          </button>
        )}
      </>,
    );
  };

  const zoneTile = (zone: Zone, k: string) => {
    const d = dimOf(k);
    if (!d) return null;
    const open = panel?.kind === "dim" && panel.zone === zone && panel.key === k;
    return (
      <ZoneTile
        key={k}
        zone={zone}
        dim={d}
        name={d.label}
        summary={summaryOf(k)}
        expanded={open}
        onToggle={(anchor) => (open ? closeDimPop() : openDimPop(anchor, () => setPanel({ kind: "dim", zone, key: k })))}
        onRemove={() => apply(moveDimension(q, k, zone, "list"))}
      />
    );
  };

  /** The ONE tile of a dimension with levels in a zone: its name, the levels shown there, and all of them move with it. */
  const zoneGroupTile = (zone: Zone, g: (typeof groups)[number], keys: string[]) => {
    const first = dimOf(keys[0]);
    if (!first) return null;
    const open = panel?.kind === "group" && panel.zone === zone && panel.head === g.head.key;
    const shown = keys.map((k) => dimOf(k)).filter((d): d is CubeDimension => !!d);
    return (
      <ZoneTile
        key={`gruppe-${g.head.key}`}
        zone={zone}
        dim={first}
        keys={keys}
        name={g.label}
        level={shown.map((d) => d.label).join(", ")}
        summary={groupSummary(shown)}
        expanded={open}
        onToggle={(anchor) => (open ? closeDimPop() : openDimPop(anchor, () => setPanel({ kind: "group", zone, head: g.head.key })))}
        onRemove={() => apply(moveDimensions(q, keys, zone, "list"))}
      />
    );
  };
  const zoneTiles = (zone: Zone) => zoneItems(zone).map((item) => (item.kind === "dim" ? zoneTile(zone, item.key) : zoneGroupTile(zone, item.group, item.keys)));

  /**
   * The opened tile of a dimension with levels in a zone: its LEVELS are the
   * entries ("Firstname", "Lastname"), each with its own members below it. A level
   * is added to the zone or taken out of it here; the last one takes the tile along.
   */
  const zoneGroupPanel = () => {
    if (panel?.kind !== "group") return undefined;
    const zone = panel.zone;
    const g = groups.find((x) => x.head.key === panel.head);
    if (!g) return undefined;
    const list = zoneKeys(zone);
    const here = list.filter((k) => g.levels.some((l) => l.key === k));
    // a new level goes right behind the levels of its dimension that are already here
    const behind = here.length ? list[list.indexOf(here[here.length - 1]) + 1] : undefined;
    const add = (k: string) => {
      // as a page filter it is added (it may stay on the rows or columns); otherwise it moves here
      const from: Place = zone === "pages" ? "list" : q.rows.includes(k) ? "rows" : q.columns.includes(k) ? "columns" : "list";
      apply(moveDimension(q, k, from, zone, behind));
    };
    const moves: Zone[] = zone === "rows" ? ["columns"] : zone === "columns" ? ["rows"] : ["rows", "columns"];
    const single = here.length === 1 ? here[0] : undefined;
    return (
      <div className="rb-dimtree">
        <div className="rb-dimtree-head">
          <b>{g.label}</b>
          <span className="eb-muted">Levels</span>
          <button type="button" className="linkbtn" onClick={closeDimPop}>
            Close
          </button>
        </div>
        {g.levels.map((l) => (
          <TimeLevelRow
            key={l.key}
            dim={l}
            nodes={treeOf(l)}
            selected={selection(q, l.key)}
            inZone={usedDims.has(l.key)}
            // a dimension with one level shows its members right away
            open={openLevel === l.key || g.levels.length === 1}
            onToggleOpen={() => setOpenLevel(openLevel === l.key ? null : l.key)}
            onToggleAll={() => apply(toggleBranch(q, l.key, { key: l.key, label: l.label, children: treeOf(l) ?? [] }))}
            onToggleMember={(k) => apply(toggleMember(q, l.key, k))}
            onToggleBranch={(n) => apply(toggleBranch(q, l.key, n))}
            onAddToRows={() => add(l.key)}
            action={
              here.includes(l.key) ? (
                <button type="button" className="eb-level-add" title={`Remove ${l.label} from “${ZONE_NAME[zone]}”`} onClick={() => apply(moveDimension(q, l.key, zone, "list"))}>
                  Remove
                </button>
              ) : (
                <button type="button" className="eb-level-add" title={`${l.label} to “${ZONE_NAME[zone]}”`} onClick={() => add(l.key)}>
                  → {ZONE_NAME[zone]}
                </button>
              )
            }
          />
        ))}
        <div className="rb-dimtree-foot">
          {moves.map((to) => (
            <button key={to} type="button" className="linkbtn" title={`Move ${g.label} from “${ZONE_NAME[zone]}” to “${ZONE_NAME[to]}”`} onClick={() => apply(moveDimensions(q, here, zone, to))}>
              Move to {ZONE_NAME[to]}
            </button>
          ))}
          {single !== undefined && zone !== "pages" && !(q.pages ?? []).includes(single) && (
            <button type="button" className="linkbtn" title="Also show as a page filter above the result" onClick={() => apply(moveDimension(q, single, "list", "pages"))}>
              Add to page filters
            </button>
          )}
        </div>
      </div>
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
      setMenu({ kind: "member", dim: r.rowFields[dimIndex].key, dimLabel: r.rowFields[dimIndex].label, member: memberKey, memberLabel, anchor });
    },
    onCellDrillThrough: (row: CubeResultRow, column: CubeResultColumn) => {
      const r = result?.result;
      if (!r) return;
      const rows = r.rowFields.map((f, i) => ({ dim: f.key, member: row.keys[i] })).filter((x) => x.member !== undefined);
      const col = r.columnField && column.member !== undefined ? { dim: r.columnField.key, member: column.member } : undefined;
      setDrillThrough({
        cell: {
          ...(rows.length ? { rows } : {}),
          ...(col ? { column: col } : {}),
          measure: column.measure,
        },
        title: `${row.label} · ${column.label}`,
      });
    },
    sortMark,
    marks: columnMarks(q),
  };

  // The chart picker: the four main kinds as buttons, the rest behind "Weitere". A
  // kind outside the main set is shown as the fifth, active button right away and
  // stays selectable in the popover, where the active one is marked.
  const shownKinds: ChartKind[] = MAIN_CHART_KINDS.includes(analysis.chart) ? MAIN_CHART_KINDS : [...MAIN_CHART_KINDS, analysis.chart];
  const restKinds = CHART_KINDS.filter((k) => !MAIN_CHART_KINDS.includes(k));

  /**
   * The unused dimensions: the full-width bar above page filters, rows and
   * the result.
   */
  const dims = (
    // a card with a title bar like the tables of the Reports page, as the zones
    <section className="rb-card rb-dims" aria-label="Dimensions">
      <div className="rb-card-head">
        <span>Dimensions</span>
      </div>
      <div className="rb-dims-body">
        <input
          className="eb-input eb-dimsearch"
          type="search"
          value={search}
          placeholder="Search dimensions…"
          aria-label="Search dimensions"
          onChange={(e) => setSearch(e.target.value)}
        />
        <div className="rb-fieldlist">
          <ListDrop accepts={dragDim}>
            {groups.map(
              (g) =>
                g.shown &&
                g.first && (
                  <TimeGroupTile
                    key={`gruppe-${g.head.key}`}
                    label={g.label}
                    summary={groupSummary(g.levels)}
                    defaultKey={g.first.key}
                    expanded={openGroup === g}
                    onAdd={() => apply(moveDimension(q, g.first.key, "list", "rows"))}
                    onToggle={(anchor) => (openGroup === g ? closeDimPop() : openDimPop(anchor, () => setGroupTree(g.head.key)))}
                  />
                ),
            )}
            {available.map((d) => (
              <AvailableTile
                key={d.key}
                dim={d}
                summary={summaryOf(d.key)}
                expanded={openKey === d.key}
                onAdd={() => apply(moveDimension(q, d.key, "list", "rows"))}
                onToggle={(anchor) => (openKey === d.key ? closeDimPop() : openDimPop(anchor, () => setOpenDim(d.key)))}
              />
            ))}
            {available.length === 0 && !anyGroupShown && (
              <span className="eb-muted">{cube ? "All dimensions are already in a zone." : "No cube is selected for this report yet."}</span>
            )}
          </ListDrop>
        </div>
      </div>
    </section>
  );

  // The content of the one open dimension popover: an unused dimension, the time
  // group with its levels, or a dimension in a zone – the same tree each time.
  const dimPopContent =
    openKey && openDef ? (
      memberTree(openDef, closeDimPop)
    ) : openGroup ? (
      <div className="rb-dimtree">
        <div className="rb-dimtree-head">
          <b>{openGroup.label}</b>
          <span className="eb-muted">Levels</span>
          <button type="button" className="linkbtn" onClick={closeDimPop}>
            Close
          </button>
        </div>
        {openGroup.levels.map((l) => (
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
    ) : panel?.kind === "dim" ? (
      zonePanel(panel.zone)
    ) : panel?.kind === "group" ? (
      zoneGroupPanel()
    ) : null;

  return (
    <DndContext sensors={sensors} onDragStart={onDragStart} onDragEnd={onDragEnd} onDragCancel={() => setDragging(null)}>
      <div className={`rb${maximized ? " maximized" : ""}`}>
        {dimAnchor && dimPopContent && (
          <Popover anchor={dimAnchor} onClose={closeDimPop} label="Members" role="dialog" className="eb-dimpop">
            {dimPopContent}
          </Popover>
        )}
        <div className={`rb-body${cube ? "" : " solo"}`}>
          {/* ── Top: the unused dimensions, full width ────────────────────── */}
          {dims}

          {/* ── Left: page filters and rows ──────────────────────────────── */}
          {cube && (
            <aside className="rb-side" aria-label="Page filters and rows">
              <DropZone zone="pages" label="Page filters" accepts={dragDim}>
                {zoneTiles("pages")}
              </DropZone>
              <DropZone
                zone="rows"
                label="Rows"
                hint={q.rows.length === 0 ? "Drop a dimension here (max. 2)" : undefined}
                accepts={dragDim}
                extra={
                  q.rows.length > 0 ? (
                    <Switch
                      label="Nonempty"
                      title="Hide rows without data"
                      checked={!q.showEmpty}
                      onChange={(v) => apply({ ...q, showEmpty: v ? undefined : true })}
                    />
                  ) : undefined
                }
              >
                {zoneTiles("rows")}
              </DropZone>
            </aside>
          )}

          {/* ── Right: zones, panels, display, result ──────────────────────── */}
          <section className="rb-main">
            {!cube ? (
              <div className="rb-start">
                <h3>Where would you like to start?</h3>
                <p className="empty">Start with a template and adapt it – the cube is fixed on the Reports page via “New report” under the respective cube.</p>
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
                  panel={
                    panel?.kind === "measures" ? (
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
                    ) : undefined
                  }
                  extra={
                    q.columns.length > 0 ? (
                      <Switch
                        label="Total"
                        title="Total column for the cross table"
                        checked={!!q.totalColumn}
                        onChange={(v) => apply({ ...q, totalColumn: v ? true : undefined })}
                      />
                    ) : undefined
                  }
                >
                  <MeasuresTile count={q.measures.length} expanded={panel?.kind === "measures"} onToggle={() => setPanel(panel?.kind === "measures" ? null : { kind: "measures" })} />
                  {zoneTiles("columns")}
                </DropZone>

                {hint && (
                  <p className="rb-hint" role="status">
                    {hint}
                  </p>
                )}

                <div className="eb-toolbar">
                  <span className="eb-undo">
                    <button type="button" className="eb-iconbtn" title="Undo" aria-label="Undo" disabled={!hist.canUndo} onClick={hist.undo}>
                      <Icon name="undo" />
                    </button>
                    <button type="button" className="eb-iconbtn" title="Redo" aria-label="Redo" disabled={!hist.canRedo} onClick={hist.redo}>
                      <Icon name="redo" />
                    </button>
                  </span>
                  <div className="rb-kinds" role="radiogroup" aria-label="Chart type">
                    {shownKinds.map((k) => (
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
                    <button type="button" className="rb-kinds-more" title="More chart types" {...moreKinds.trigger}>
                      More
                      <Icon name="caret" />
                    </button>
                  </div>
                  {moreKinds.anchor && (
                    <Popover anchor={moreKinds.anchor} onClose={moreKinds.close} label="More chart types">
                      {restKinds.map((k) => (
                        <button
                          key={k}
                          type="button"
                          role="menuitemradio"
                          aria-checked={analysis.chart === k}
                          className="eb-item"
                          title={CHART_LABEL[k]}
                          onClick={() => {
                            moreKinds.close();
                            setChartChosen(true);
                            setPart({ chart: k });
                          }}
                        >
                          <span className="eb-item-tick">{analysis.chart === k && <Icon name="check" />}</span>
                          <ChartIcon kind={k} />
                          <span className="eb-item-text">{CHART_LABEL[k]}</span>
                        </button>
                      ))}
                    </Popover>
                  )}
                  <span className="eb-toolbar-actions">
                    <button
                      type="button"
                      className="eb-iconbtn"
                      aria-pressed={maximized}
                      title={maximized ? "Minimize result" : "Maximize result"}
                      aria-label={maximized ? "Minimize result" : "Maximize result"}
                      onClick={() => setMaximized((v) => !v)}
                    >
                      <Icon name={maximized ? "restore" : "maximize"} />
                    </button>
                    <button type="button" className="eb-iconbtn" title="Chart options: data labels and axes" aria-label="Chart options" disabled={!analysis} {...chartOpts.trigger}>
                      <Icon name="sliders" />
                    </button>
                    <button
                      type="button"
                      className="btn small eb-csv"
                      title="Download the result as CSV (for Excel)"
                      disabled={!result}
                      onClick={() => result && downloadCsv(meta.title, result.result)}
                    >
                      <Icon name="export" /> CSV
                    </button>
                  </span>
                </div>

                {chartOpts.anchor && analysis && (
                  <Popover anchor={chartOpts.anchor} onClose={chartOpts.close} label="Chart options" role="dialog" className="eb-chartopts" align="right">
                    <Switch label="Data labels" title="Show the values on the chart" checked={!!analysis.labels} onChange={(v) => setPart({ labels: v || undefined })} />
                    <div className="eb-divider" />
                    <div className="eb-opt-head">Axes options</div>
                    <div className="eb-opt-sub">applies to the first value axis</div>
                    <label className="eb-opt-row">
                      <span>Axis title</span>
                      <input
                        className="eb-input"
                        value={analysis.axis?.title ?? ""}
                        maxLength={40}
                        placeholder="e.g. Tickets"
                        aria-label="Axis title"
                        onChange={(e) => setPart({ axis: { ...analysis.axis, title: e.target.value || undefined } })}
                      />
                    </label>
                    <div className="eb-opt-grid">
                      <AxisNum label="Min" value={analysis.axis?.min} onCommit={(v) => setPart({ axis: { ...analysis.axis, min: v } })} />
                      <AxisNum label="Max" value={analysis.axis?.max} onCommit={(v) => setPart({ axis: { ...analysis.axis, max: v } })} />
                      <AxisNum label="Step" value={analysis.axis?.step} onCommit={(v) => setPart({ axis: { ...analysis.axis, step: v } })} />
                    </div>
                  </Popover>
                )}

                {/* title and description are edited once, in the report header above */}
                <div className="card rb-result" data-loading={loading || undefined}>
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
                        Open the “Measures” tile in “Columns” and choose a measure, or drop a dimension into “Rows” – the selection is computed below live.
                      </span>
                    </div>
                  ) : queryError ? (
                    <div className="rb-placeholder err">
                      <b>{queryError}</b>
                    </div>
                  ) : result ? (
                    <>
                      <CubeView
                        result={result.result}
                        chart={analysis.chart}
                        height={340}
                        labels={analysis.labels}
                        axis={analysis.axis}
                        series={analysis.series}
                        onSeriesClick={SERIES_KINDS.includes(analysis.chart) ? (key, x, y) => setSeriesMenu({ key, anchor: new DOMRect(x, y, 0, 0) }) : undefined}
                        {...table}
                      />
                      {seriesMenu && (
                        <SeriesMenu
                          anchor={seriesMenu.anchor}
                          label={result.result.columnMeta.find((c) => cubeColumnKey(c.measure, c.member) === seriesMenu.key)?.label ?? ""}
                          style={analysis.series?.[seriesMenu.key] ?? {}}
                          axes={AXIS_KINDS.includes(analysis.chart)}
                          onChange={(patch) => setSeries(seriesMenu.key, patch)}
                          onClose={() => setSeriesMenu(null)}
                        />
                      )}
                      <div className="src-note">
                        {fmt(result.result.rows.length)} {result.result.rows.length === 1 ? "row" : "rows"}
                        {result.sourceLabel ? ` · Source: ${result.sourceLabel}` : ""}
                        {result.source === "sample" ? " (sample data)" : ""}
                      </div>
                    </>
                  ) : (
                    <div className="rb-placeholder">
                      <span>Computing…</span>
                    </div>
                  )}
                </div>
              </>
            )}
          </section>
        </div>
      </div>

      <DragOverlay dropAnimation={null}>
        {dragging && <TileGhost label={dragging.type === "measure" ? measureLabel(dragging.key) : dragLabel(dragging.key)} />}
      </DragOverlay>

      {menu &&
        cube && (
          <HeaderMenu
            target={menu}
            cube={cube}
            query={q}
            timeAgo={timeAgo}
            known={menu.kind === "member" ? members[menu.dim] : undefined}
            onAction={(action) => apply(applyHeaderAction(q, action, cube))}
            onDrillThrough={(dim, member, label) => setDrillThrough({ cell: { rows: [{ dim, member }] }, title: label })}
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
      {memberFormula &&
        cube && (
          <MemberFormulaDialog
            dim={memberFormula.dim}
            knownMembers={members[memberFormula.dim.key] ?? []}
            existing={(q.calculatedMembers ?? []).filter((cm) => cm.dim === memberFormula.dim.key)}
            editing={memberFormula.editing}
            onSave={(cm) => {
              const r = saveCalculatedMember(q, cube, cm);
              apply(r);
              if (!isRefusal(r)) setMemberFormula(null);
            }}
            onDelete={(dimKey, key) => {
              const r = deleteCalculatedMember(q, cube, dimKey, key);
              if (isRefusal(r)) return r.refused;
              apply(r);
              setMemberFormula(null);
              return null;
            }}
            onClose={() => setMemberFormula(null)}
          />
        )}
      {drillThrough &&
        cube && (
          <DrillThroughDialog
            cubeId={cube.id}
            query={q}
            cell={drillThrough.cell}
            title={drillThrough.title}
            onClose={() => setDrillThrough(null)}
          />
        )}
    </DndContext>
  );
}

/**
 * One number of the axes options. It commits as soon as the text is a complete
 * number, so "0.5" can be typed digit by digit and nothing depends on blur
 * (which also fires when the user only switches the tab). An unparseable
 * intermediate state ("-", "1.") waits for the next digit; an empty field
 * removes the value again.
 */
function AxisNum({ label, value, onCommit }: { label: string; value?: number; onCommit: (v: number | undefined) => void }) {
  const [text, setText] = useState(value === undefined ? "" : String(value));
  useEffect(() => {
    setText(value === undefined ? "" : String(value));
  }, [value]);
  function onChange(e: React.ChangeEvent<HTMLInputElement>) {
    const raw = e.target.value;
    setText(raw);
    if (raw.trim() === "") {
      if (value !== undefined) onCommit(undefined);
      return;
    }
    const n = Number(raw);
    if (Number.isFinite(n)) onCommit(n);
  }
  return (
    <label className="eb-opt-num">
      <span>{label}</span>
      <input
        className="eb-input"
        type="text"
        inputMode="decimal"
        value={text}
        onChange={onChange}
        aria-label={`Axis: ${label}`}
      />
    </label>
  );
}

/** Chart kinds whose legend entries are series with a color of their own. */
const SERIES_KINDS: ChartKind[] = ["bar", "hbar", "stacked", "line", "area", "timeline"];
/** Chart kinds with a vertical value axis that can be split into left and right. */
const AXIS_KINDS: ChartKind[] = ["bar", "line", "area", "timeline"];

/** The CSS variable of a series color token (follows --chart-1 .. --chart-8 of the active design). */
const COLOR_VAR: Record<SeriesColor, string> = {
  accent: "var(--chart-1)",
  lime: "var(--chart-2)",
  warn: "var(--chart-3)",
  bad: "var(--chart-4)",
  accent2: "var(--chart-5)",
  good: "var(--chart-6)",
  ink3: "var(--chart-7)",
  nc: "var(--chart-8)",
};

const COLOR_NAME: Record<SeriesColor, string> = {
  accent: "Series 1",
  lime: "Series 2",
  warn: "Series 3",
  bad: "Series 4",
  accent2: "Series 5",
  good: "Series 6",
  ink3: "Series 7",
  nc: "Series 8",
};

const SWATCH_ORDER: SeriesColor[] = [...SERIES_COLORS].sort((a, b) => COLOR_NAME[a].localeCompare(COLOR_NAME[b]));

/** eazyBI-style series settings, opened from a legend entry: color and value axis. */
function SeriesMenu({
  anchor,
  label,
  style,
  axes,
  onChange,
  onClose,
}: {
  anchor: DOMRect;
  label: string;
  style: SeriesStyle;
  axes: boolean;
  onChange: (patch: SeriesStyle) => void;
  onClose: () => void;
}) {
  return (
    <Popover anchor={anchor} onClose={onClose} label={`Series options: ${label}`} role="dialog" className="eb-seriesopts">
      <div className="eb-opt-head">{label}</div>
      <div className="eb-opt-sub">Color</div>
      <div className="eb-swatches">
        <button type="button" className="eb-swatch auto" aria-pressed={!style.color} title="Automatic" onClick={() => onChange({ color: undefined })}>
          Auto
        </button>
        {SWATCH_ORDER.map((c) => (
          <button
            key={c}
            type="button"
            className="eb-swatch"
            aria-pressed={style.color === c}
            aria-label={COLOR_NAME[c]}
            title={COLOR_NAME[c]}
            style={{ background: COLOR_VAR[c] }}
            onClick={() => onChange({ color: c })}
          />
        ))}
      </div>
      {axes && (
        <>
          <div className="eb-divider" />
          <div className="eb-opt-sub">Value axis</div>
          <div className="eb-opt-row eb-axis-radios" role="radiogroup" aria-label="Value axis">
            <label>
              <input type="radio" name="series-axis" checked={style.axis !== "right"} onChange={() => onChange({ axis: undefined })} /> Left
            </label>
            <label>
              <input type="radio" name="series-axis" checked={style.axis === "right"} onChange={() => onChange({ axis: "right" })} /> Right
            </label>
          </div>
        </>
      )}
    </Popover>
  );
}
