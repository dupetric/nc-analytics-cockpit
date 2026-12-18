"use client";

import {
  closestCorners,
  DndContext,
  DragOverlay,
  PointerSensor,
  pointerWithin,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getCube, registerCubes } from "@/lib/cube/cubes";
import type { DrillThroughCell } from "@/lib/cube/drillthrough";
import { MEASURES_DIM, type CubeQueryV2, type DimensionSpec } from "@/lib/cube/query";
import { cubeLogicalDimensions, logicalDimension, type CubeDef } from "@/lib/cube/schema";
import {
  analysisError,
  cleanSeriesStyles,
  hasAxisOptions,
  type AnalysisV2,
  type ChartKind,
  type SeriesStyle,
} from "@/lib/report/editor/builder/spec";
import type { EditorReportDef, ReportStatus } from "@/lib/report/editor/store";
import type { TeamKey } from "@/lib/teams";
import { BuilderOverlays, type MemberFormulaTarget } from "./BuilderOverlays";
import { BuilderResultCard } from "./BuilderResultCard";
import { CubeSelector, SourceOnlyNotice } from "./BuilderStartState";
import { BuilderToolbar } from "./BuilderToolbar";
import { SqlInspectModal } from "./SqlInspectModal";
import { sqlReportFromMdx } from "@/lib/sql/guard";
import { DimensionsStrip } from "./DimensionsStrip";
import {
  DropZone,
  Switch,
  TileGhost,
  useZoneLabel,
  type DragData,
  type DropData,
  type DropIndicator,
} from "./DimensionTile";
import type { MenuTarget } from "./HeaderMenu";
import { Icon } from "./icons";
import { reorderMeasure, type CalculatedMeasureV2 } from "./measures";
import {
  axisDims,
  EMPTY,
  isRefusal,
  loadReportFromMdx,
  moveDimension,
  placedDimensions,
  removeDimension,
  reorderInZone,
  sameAnalysis,
  serializeIfChanged,
  setNonEmpty,
  setTotals,
  type LoadedReportState,
  type Refusal,
  type TEMPLATES,
  type Zone,
} from "./model";
import { placeWithStaged, specToStage, type StagedSpecs } from "./staged";
import { useCubeBuilderData } from "./useCubeBuilderData";
import { useHistory } from "./useHistory";
import { ZoneCardList } from "./ZoneCardList";

type Meta = { title: string; description: string; team: TeamKey; status: ReportStatus };

const collisionDetection: CollisionDetection = (args) => {
  const inside = pointerWithin(args);
  return inside.length > 0 ? inside : closestCorners(args);
};

function autoChart(query: CubeQueryV2, cube: CubeDef): ChartKind {
  const nonMeasureRows = query.rows.filter((r) => r.dim !== MEASURES_DIM);
  const nonMeasureCols = query.columns.filter((c) => c.dim !== MEASURES_DIM);
  if (nonMeasureRows.length === 0) return nonMeasureCols.length > 0 ? "bar" : "kpi";
  const first = logicalDimension(cube, nonMeasureRows[0]!.dim);
  if (nonMeasureCols.length > 0) return first?.kind === "time" ? "line" : "stacked";
  return first?.kind === "time" ? "line" : "bar";
}

/**
 * eazyBI-style visual report builder ("Baukasten") on the pure v2 query model.
 * Untouched v1 reports open seamlessly via `loadReportFromMdx` and are never
 * rewritten until edited (`serializeIfChanged`).
 */
export function ReportBuilder({
  def,
  cubes,
  meta,
  onMetaChange,
  mdx,
  onMdxChange,
  onOpenSource,
  onOpenSql,
  onForkToSql,
  onSelectedCubeChange,
  initialCube,
}: {
  def: EditorReportDef;
  cubes: CubeDef[];
  meta: Meta;
  onMetaChange: (patch: Partial<Meta>) => void;
  mdx: string;
  onMdxChange: (next: string) => void;
  onOpenSource: () => void;
  onOpenSql?: () => void;
  onForkToSql?: (sql: string, chart: ChartKind) => void;
  onSelectedCubeChange?: (cubeId: string | undefined) => void;
  initialCube?: string;
}) {
  const tZones = useTranslations("reportBuilder.zones");
  const tPlace = useTranslations("reportBuilder.placement");
  const tErr = useTranslations("reportBuilder.errors");
  const tMeasures = useTranslations("reportBuilder.measures");
  const tBuilder = useTranslations("reportBuilder.builder");
  const zoneLabel = useZoneLabel();

  const registered = useRef(false);
  if (!registered.current) {
    registerCubes(cubes.filter((c) => !["eingang", "tickets", "mitarbeiter"].includes(c.id)));
    registered.current = true;
  }

  const initialLoaded = useMemo(
    () => loadReportFromMdx(def.mdx, cubes, initialCube),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- run once on mount for def.mdx
    [],
  );
  const loadedRef = useRef<LoadedReportState>(initialLoaded);
  const hist = useHistory<AnalysisV2 | null>(() => initialLoaded.analysis, sameAnalysis);
  const histReset = hist.reset;
  const analysis = hist.value;

  const [chartChosen, setChartChosen] = useState(() => initialLoaded.analysis !== null && !!initialLoaded.analysis.cube);
  const chartChosenRef = useRef(chartChosen);
  chartChosenRef.current = chartChosen;

  const [dragging, setDragging] = useState<DragData | null>(null);
  const [dropIndicator, setDropIndicator] = useState<DropIndicator>(null);
  const [openCard, setOpenCard] = useState<{ zone: Zone; dim: string } | null>(null);
  /** Preselections of the cards in the "Dimensions" strip (not placed, no effect on the result). */
  const [staged, setStaged] = useState<StagedSpecs>({});
  const [hint, setHint] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [maximized, setMaximized] = useState(false);
  const [menu, setMenu] = useState<MenuTarget | null>(null);
  const [formula, setFormula] = useState<{ editing?: CalculatedMeasureV2 } | null>(null);
  const [memberFormula, setMemberFormula] = useState<MemberFormulaTarget | null>(null);
  const [drillThrough, setDrillThrough] = useState<{ cell: DrillThroughCell; title: string } | null>(null);
  const [inspectSqlOpen, setInspectSqlOpen] = useState(false);

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));
  const cube = analysis?.cube ? getCube(analysis.cube) : undefined;
  const error = analysis && analysis.cube ? analysisError(analysis) : null;
  const valid = !!analysis && !!cube && error === null;
  const data = useCubeBuilderData(cube, analysis, valid, tErr("engineError"));

  const emitted = useRef(def.mdx);
  useEffect(() => {
    if (!valid || !analysis) return;
    const next = serializeIfChanged(analysis, loadedRef.current);
    if (next !== null && next !== emitted.current) {
      emitted.current = next;
      onMdxChange(next);
    }
  }, [analysis, valid, onMdxChange]);

  useEffect(() => {
    if (mdx === emitted.current) return;
    emitted.current = mdx;
    const reloaded = loadReportFromMdx(mdx, cubes, initialCube);
    loadedRef.current = reloaded;
    histReset(reloaded.analysis);
    setChartChosen(reloaded.analysis !== null && !!reloaded.analysis.cube);
    setOpenCard(null);
  }, [mdx, cubes, initialCube, histReset]);

  useEffect(() => {
    onSelectedCubeChange?.(analysis?.cube || undefined);
  }, [analysis?.cube, onSelectedCubeChange]);

  useEffect(() => {
    if (!openCard || !analysis) return;
    if (!axisDims(analysis.query, openCard.zone).includes(openCard.dim)) setOpenCard(null);
  }, [openCard, analysis]);

  useEffect(() => {
    if (!maximized) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMaximized(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [maximized]);

  const translateRefusal = useCallback(
    (r: Refusal): string => {
      if (!r.code || r.code === "invalidFormula" || r.code === "engineError") return r.refused;
      return tErr(r.code, r.params as Record<string, string | number> | undefined);
    },
    [tErr],
  );

  const flash = useCallback((text: string) => {
    setHint(text);
    window.setTimeout(() => setHint((cur) => (cur === text ? null : cur)), 4000);
  }, []);

  const announce = useCallback((text: string) => {
    setAnnouncement("");
    requestAnimationFrame(() => setAnnouncement(text));
  }, []);

  const apply = useCallback(
    (next: CubeQueryV2 | Refusal): boolean => {
      if (isRefusal(next)) {
        flash(translateRefusal(next));
        return false;
      }
      const a = hist.latest();
      if (!a || !a.cube) return false;
      const c = getCube(a.cube);
      if (!c) return false;
      hist.set({ ...a, query: next, chart: chartChosenRef.current ? a.chart : autoChart(next, c) });
      return true;
    },
    [flash, hist, translateRefusal],
  );

  const setPart = useCallback(
    (patch: Partial<Pick<AnalysisV2, "chart" | "title" | "description" | "labels" | "axis" | "series">>) => {
      const a = hist.latest();
      if (!a) return;
      const next: AnalysisV2 = { ...a, ...patch };
      if (next.axis !== undefined && !hasAxisOptions(next.axis)) delete next.axis;
      if (next.series === undefined) delete next.series;
      hist.set(next);
    },
    [hist],
  );

  const setSeries = useCallback(
    (key: string, patch: SeriesStyle) => {
      const a = hist.latest();
      if (!a) return;
      setPart({ series: cleanSeriesStyles({ ...a.series, [key]: { ...a.series?.[key], ...patch } }) });
    },
    [hist, setPart],
  );

  const dimLabelOf = (key: string) =>
    key === MEASURES_DIM ? tMeasures("title") : (cube ? logicalDimension(cube, key)?.label : undefined) ?? key;
  const measureLabelOf = (key: string) =>
    cube?.measures.find((m) => m.key === key)?.label ?? analysis?.query.calculated?.find((c) => c.key === key)?.label ?? key;

  function selectCube(cubeId: string) {
    hist.set({ ...EMPTY, cube: cubeId });
    setChartChosen(false);
    setStaged({});
    setOpenCard(null);
  }

  function applyTemplate(tpl: (typeof TEMPLATES)[number]) {
    hist.set({ ...tpl.analysis });
    setChartChosen(true);
    if (!meta.title.trim() || meta.title === "New report" || meta.title === "Neuer Report") {
      onMetaChange({ title: tpl.title });
    }
  }

  function stage(dimKey: string, spec: DimensionSpec | undefined) {
    setStaged((cur) => {
      if (!spec && !(dimKey in cur)) return cur;
      const next = { ...cur };
      if (spec) next[dimKey] = spec;
      else delete next[dimKey];
      return next;
    });
  }

  /** Takes a card out of `zone`; if it is then placed nowhere, its selection stays as preselection. */
  function removeFrom(dimKey: string, zone: Zone): boolean {
    if (!analysis || !cube) return false;
    const before = analysis.query;
    const next = removeDimension(before, dimKey, zone, cube);
    if (!apply(next)) return false;
    if (!isRefusal(next) && !placedDimensions(next).has(dimKey)) stage(dimKey, specToStage(before.dimensions[dimKey], zone));
    return true;
  }

  function handlePlace(dimKey: string, zone: Zone) {
    if (!analysis || !cube) return;
    if (apply(placeWithStaged(analysis.query, dimKey, zone, undefined, cube, staged[dimKey]))) {
      stage(dimKey, undefined);
      announce(tPlace("announcedPlaced", { name: dimLabelOf(dimKey), zone: zoneLabel(zone) }));
    }
  }

  function handleMove(dimKey: string, from: Zone, to: Zone) {
    if (!analysis || !cube) return;
    if (apply(moveDimension(analysis.query, dimKey, from, to, undefined, cube))) {
      if (openCard?.zone === from && openCard.dim === dimKey) setOpenCard({ zone: to, dim: dimKey });
      announce(tPlace("announcedMoved", { name: dimLabelOf(dimKey), zone: zoneLabel(to) }));
    }
  }

  function handleReorder(dimKey: string, zone: Zone, toIndex: number) {
    if (!analysis) return;
    if (apply(reorderInZone(analysis.query, zone, dimKey, toIndex))) {
      announce(tPlace("announcedReordered", { name: dimLabelOf(dimKey), zone: zoneLabel(zone) }));
    }
  }

  function handleRemove(dimKey: string, zone: Zone) {
    if (removeFrom(dimKey, zone)) {
      if (openCard?.zone === zone && openCard.dim === dimKey) setOpenCard(null);
      announce(tPlace("announcedRemoved", { name: dimLabelOf(dimKey) }));
    }
  }

  function onDragStart(e: DragStartEvent) {
    setDragging((e.active.data.current as DragData | undefined) ?? null);
    setDropIndicator(null);
  }

  function onDragOver(e: DragOverEvent) {
    const activeData = e.active.data.current as DragData | undefined;
    const over = e.over?.data.current as DropData | undefined;
    if (!activeData || activeData.type !== "dim" || !analysis || over?.type !== "zone" || over.zone === "list") {
      setDropIndicator(null);
      return;
    }
    setDropIndicator({ zone: over.zone, index: over.index ?? axisDims(analysis.query, over.zone).length });
  }

  function onDragEnd(e: DragEndEvent) {
    const indicator = dropIndicator;
    setDragging(null);
    setDropIndicator(null);
    const activeData = e.active.data.current as DragData | undefined;
    const over = e.over?.data.current as DropData | undefined;
    if (!activeData || !analysis || !cube) return;
    const q = analysis.query;

    if (activeData.type === "measure") {
      if (over?.type === "measure" && over.key !== activeData.key) apply(reorderMeasure(q, activeData.key, over.key));
      return;
    }
    if (over?.type !== "zone") return;

    if (over.zone === "list") {
      if (activeData.from !== "list" && removeFrom(activeData.key, activeData.from)) {
        announce(tPlace("announcedRemoved", { name: dimLabelOf(activeData.key) }));
      }
      return;
    }

    const targetIndex = over.index ?? (indicator?.zone === over.zone ? indicator.index : undefined);
    const moved =
      activeData.from === "list"
        ? placeWithStaged(q, activeData.key, over.zone, targetIndex, cube, staged[activeData.key])
        : moveDimension(q, activeData.key, activeData.from, over.zone, targetIndex, cube);
    if (apply(moved)) {
      if (activeData.from === "list") {
        stage(activeData.key, undefined);
        announce(tPlace("announcedPlaced", { name: dimLabelOf(activeData.key), zone: zoneLabel(over.zone) }));
      } else if (activeData.from === over.zone) {
        announce(tPlace("announcedReordered", { name: dimLabelOf(activeData.key), zone: zoneLabel(over.zone) }));
      } else {
        if (openCard?.zone === activeData.from && openCard.dim === activeData.key) setOpenCard({ zone: over.zone, dim: activeData.key });
        announce(tPlace("announcedMoved", { name: dimLabelOf(activeData.key), zone: zoneLabel(over.zone) }));
      }
    }
  }

  if (!analysis) {
    return (
      <SourceOnlyNotice
        isSqlReport={sqlReportFromMdx(mdx) !== null}
        onOpenSql={onOpenSql}
        onOpenSource={onOpenSource}
        onPickTemplate={applyTemplate}
      />
    );
  }

  const q = analysis.query;
  const placed = placedDimensions(q);
  const unusedDims = cube ? cubeLogicalDimensions(cube).filter((d) => !placed.has(d.key)) : [];
  const draggingDim = dragging?.type === "dim";
  const draggingRegularDim = dragging?.type === "dim" && dragging.key !== MEASURES_DIM;
  const timeAgo = !!cube && q.rows.some((r) => logicalDimension(cube, r.dim)?.kind === "time");

  const zoneSharedProps = cube
    ? {
        cube,
        query: q,
        logicalInfo: data.logicalInfo,
        membersLoading: data.membersLoading,
        openCard,
        dropIndicator,
        draggingMeasure: dragging?.type === "measure",
        onToggleOpenCard: (zone: Zone, dim: string) =>
          setOpenCard((cur) => (cur?.zone === zone && cur.dim === dim ? null : { zone, dim })),
        onMove: handleMove,
        onReorder: handleReorder,
        onRemove: handleRemove,
        onApply: apply,
        onRefusalText: translateRefusal,
        onFlash: flash,
        onOpenFormula: (editing?: CalculatedMeasureV2) => setFormula({ editing }),
        onOpenMemberFormula: (dim: MemberFormulaTarget["dim"], hierarchy: string, editing?: MemberFormulaTarget["editing"]) =>
          setMemberFormula({ dim, hierarchy, editing }),
      }
    : null;

  return (
    <DndContext
      id="report-builder-dnd"
      accessibility={{
        // moves are announced by the live region below, in the user's language
        announcements: { onDragStart: () => undefined, onDragOver: () => undefined, onDragEnd: () => undefined, onDragCancel: () => undefined },
        screenReaderInstructions: { draggable: tPlace("dragInstructions") },
      }}
      sensors={sensors}
      collisionDetection={collisionDetection}
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDragEnd={onDragEnd}
      onDragCancel={() => {
        setDragging(null);
        setDropIndicator(null);
      }}
    >
      <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {announcement}
      </div>

      <div className={`rb${maximized ? " maximized" : ""}`}>
        <div className={`rb-body${cube ? "" : " solo"}`}>
          {cube && (
            <DimensionsStrip
              cube={cube}
              query={q}
              dims={unusedDims}
              staged={staged}
              logicalInfo={data.logicalInfo}
              membersLoading={data.membersLoading}
              acceptsDrop={draggingRegularDim && dragging?.type === "dim" && dragging.from !== "list"}
              onPlace={handlePlace}
              onStage={stage}
              onRefusalText={translateRefusal}
              onFlash={flash}
              onOpenMemberFormula={(dim, hierarchy, editing) => setMemberFormula({ dim, hierarchy, editing })}
            />
          )}

          {cube && zoneSharedProps && (
            <aside className="rb-side" aria-label={`${tZones("pageFilters")}, ${tZones("rows")}`}>
              <DropZone
                zone="pages"
                label={tZones("pageFilters")}
                orientation="vertical"
                hint={(q.pages?.length ?? 0) === 0 ? tZones("dragHere") : undefined}
                accepts={draggingDim}
                extra={
                  (q.pages?.length ?? 0) > 0 ? (
                    <Switch
                      label={tZones("nonEmpty")}
                      title={tZones("nonEmptyPagesTitle")}
                      checked={q.nonEmpty?.pages === true}
                      onChange={(v) => apply(setNonEmpty(q, "pages", v))}
                    />
                  ) : undefined
                }
              >
                <ZoneCardList zone="pages" orientation="vertical" {...zoneSharedProps} />
              </DropZone>

              <DropZone
                zone="rows"
                label={tZones("rows")}
                orientation="vertical"
                hint={q.rows.length === 0 ? tZones("dragHere") : undefined}
                accepts={draggingDim}
                extra={
                  q.rows.length > 0 ? (
                    <Switch
                      label={tZones("nonEmpty")}
                      title={tZones("nonEmptyRowsTitle")}
                      checked={q.nonEmpty?.rows !== false}
                      onChange={(v) => apply(setNonEmpty(q, "rows", v))}
                    />
                  ) : undefined
                }
              >
                <ZoneCardList zone="rows" orientation="vertical" {...zoneSharedProps} />
              </DropZone>
            </aside>
          )}

          <section className="rb-main">
            {!cube || !zoneSharedProps ? (
              <CubeSelector cubes={cubes} onPickCube={selectCube} onPickTemplate={applyTemplate} />
            ) : (
              <>
                <DropZone
                  zone="columns"
                  label={tZones("columns")}
                  orientation="horizontal"
                  hint={q.columns.length === 0 ? tZones("dragHere") : undefined}
                  accepts={draggingDim}
                  extra={
                    q.columns.some((c) => c.dim !== MEASURES_DIM) ? (
                      <Switch
                        label={tZones("totalColumn")}
                        title={tZones("totalColumnTitle")}
                        checked={q.totals?.columns === true}
                        onChange={(v) => apply(setTotals(q, "columns", v))}
                      />
                    ) : undefined
                  }
                >
                  <ZoneCardList zone="columns" orientation="horizontal" {...zoneSharedProps} />
                </DropZone>

                {hint && (
                  <div className="rb-hint" role="alert">
                    <span>{hint}</span>
                    <button type="button" className="eb-card-btn" aria-label={tBuilder("dismissHint")} onClick={() => setHint(null)}>
                      <Icon name="close" />
                    </button>
                  </div>
                )}

                <BuilderToolbar
                  analysis={analysis}
                  canUndo={hist.canUndo}
                  canRedo={hist.canRedo}
                  maximized={maximized}
                  result={data.result?.result ?? null}
                  reportTitle={meta.title}
                  onUndo={hist.undo}
                  onRedo={hist.redo}
                  onChartChange={(kind) => {
                    setChartChosen(true);
                    setPart({ chart: kind });
                  }}
                  onToggleMaximize={() => setMaximized((v) => !v)}
                  onPatch={setPart}
                  onInspectSql={valid ? () => setInspectSqlOpen(true) : undefined}
                />

                <BuilderResultCard
                  cube={cube}
                  analysis={analysis}
                  valid={valid}
                  validationError={error}
                  result={data.result}
                  queryError={data.queryError}
                  loading={data.loading}
                  logicalInfo={data.logicalInfo}
                  membersLoading={data.membersLoading}
                  cascading={data.cascading}
                  onApply={apply}
                  onSeriesChange={setSeries}
                  onOpenHeaderMenu={setMenu}
                  onOpenDrillThrough={(cell, title) => setDrillThrough({ cell, title })}
                />
              </>
            )}
          </section>
        </div>
      </div>

      <DragOverlay dropAnimation={null}>
        {dragging && (
          <TileGhost
            label={dragging.type === "measure" ? measureLabelOf(dragging.key) : dimLabelOf(dragging.key)}
            measures={dragging.type === "measure" || dragging.key === MEASURES_DIM}
          />
        )}
      </DragOverlay>

      {cube && (
        <BuilderOverlays
          cube={cube}
          query={q}
          timeAgo={timeAgo}
          logicalInfo={data.logicalInfo}
          legacyMembers={data.legacyMembers}
          menu={menu}
          formula={formula}
          memberFormula={memberFormula}
          drillThrough={drillThrough}
          onApply={apply}
          onRefusalText={translateRefusal}
          onCloseMenu={() => setMenu(null)}
          onCloseFormula={() => setFormula(null)}
          onCloseMemberFormula={() => setMemberFormula(null)}
          onOpenDrillThrough={(cell, title) => setDrillThrough({ cell, title })}
          onCloseDrillThrough={() => setDrillThrough(null)}
        />
      )}
      {inspectSqlOpen && analysis && cube && (
        <SqlInspectModal
          analysis={analysis}
          onClose={() => setInspectSqlOpen(false)}
          onForkToSql={onForkToSql}
        />
      )}
    </DndContext>
  );
}
