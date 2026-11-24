"use client";

import {
  DndContext,
  DragOverlay,
  PointerSensor,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import { useEffect, useMemo, useRef, useState } from "react";
import { ChartIcon } from "@/components/report/ChartIcon";
import { CubeTable, CubeView } from "@/components/report/CubeView";
import { fmt } from "@/components/format";
import { getCube, registerCubes } from "@/lib/cube/cubes";
import type { CubeResult } from "@/lib/cube/engine";
import { EMPTY_QUERY, type CubeQuery } from "@/lib/cube/query";
import type { CubeDef, CubeDimension, CubeMeasure } from "@/lib/cube/schema";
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

/**
 * The report builder ("Baukasten"): pick a data area, drag measures and dimensions
 * onto the shelves, choose how to show the result. The result below updates
 * while you build – it is computed on the server with your own rights, nothing has
 * to be saved first. One report is one analysis; it is stored as a single
 * `<QueryCube … />` tag, which the "Quelltext" tab shows.
 */

type Shelf = "rows" | "columns" | "values" | "filters";
type Field = { kind: "measure" | "dimension"; key: string };
type DragData = { field: Field; from?: Shelf };
type Members = Record<string, { key: string; label: string }[]>;
type Meta = { title: string; description: string; team: Team; status: ReportStatus };
type Saved = { title: string; description: string; team: Team; mdx: string };

const SHELF: Record<Shelf, { label: string; hint: string; accepts: Field["kind"] }> = {
  values: { label: "Werte", hint: "Kennzahlen hierher ziehen", accepts: "measure" },
  rows: { label: "Zeilen", hint: "Dimension zum Aufteilen (max. 2)", accepts: "dimension" },
  columns: { label: "Spalten", hint: "Dimension für eine Kreuztabelle (max. 1)", accepts: "dimension" },
  filters: { label: "Filter", hint: "Dimension zum Eingrenzen", accepts: "dimension" },
};

/** Ready-made starting points, shown while the report is still empty. */
const TEMPLATES: { title: string; text: string; analysis: Analysis }[] = [
  {
    title: "Eingang und Abschlüsse pro Woche",
    text: "Kommt mehr herein, als geschlossen wird?",
    analysis: {
      cube: "eingang",
      chart: "line",
      showTable: false,
      query: { ...EMPTY_QUERY, measures: ["eingang", "geschlossen"], rows: ["Zeit"] },
    },
  },
  {
    title: "Ticketbestand nach Queue und Alter",
    text: "Wo liegen die alten Tickets?",
    analysis: {
      cube: "tickets",
      chart: "stacked",
      showTable: true,
      query: { ...EMPTY_QUERY, measures: ["offene"], rows: ["Queue"], columns: ["Alter"] },
    },
  },
  {
    title: "Reopen-Quote je Queue",
    text: "Welche Queue hat die meisten Wiedereröffnungen?",
    analysis: {
      cube: "eingang",
      chart: "hbar",
      showTable: false,
      query: { ...EMPTY_QUERY, measures: ["reopenquote"], rows: ["Queue"], sort: { by: "reopenquote", dir: "desc" } },
    },
  },
];

const EMPTY: Analysis = { cube: "", chart: "table", showTable: false, query: EMPTY_QUERY };

/** Filters without a selected member are not part of the query yet. */
function effective(a: Analysis): Analysis {
  return { ...a, query: { ...a.query, filters: a.query.filters.filter((f) => f.members.length > 0) } };
}

export function ReportBuilder({
  def,
  cubes,
  meta,
  onMetaChange,
  mdx,
  onMdxChange,
  onSaved,
  onOpenSource,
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
}) {
  // The browser has its own cube registry: fill it before the report body is read
  const registered = useRef(false);
  if (!registered.current) {
    registerCubes(cubes.filter((c) => !["eingang", "tickets", "mitarbeiter"].includes(c.id)));
    registered.current = true;
  }
  // null = the body is hand-written MDX the builder cannot show
  const [analysis, setAnalysis] = useState<Analysis | null>(() => analysisFromMdx(def.mdx) ?? (isStarter(def.mdx) ? EMPTY : null));
  const [chartChosen, setChartChosen] = useState(() => analysisFromMdx(def.mdx) !== null);
  const [search, setSearch] = useState("");
  const [members, setMembers] = useState<Members>({});
  const [result, setResult] = useState<{ result: CubeResult; source?: string; sourceLabel?: string } | null>(null);
  const [queryError, setQueryError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [openFilter, setOpenFilter] = useState<string | null>(null);
  const [dragging, setDragging] = useState<DragData | null>(null);
  const [hint, setHint] = useState<string | null>(null);

  const [saved, setSaved] = useState<Saved>({ title: def.title, description: def.description ?? "", team: def.team, mdx: def.mdx });
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));
  const latest = useRef(analysis);
  latest.current = analysis;
  const cube = analysis ? getCube(analysis.cube) : undefined;
  const eff = useMemo(() => (analysis ? effective(analysis) : null), [analysis]);
  const error = eff ? analysisError(eff) : null;
  const valid = !!eff && error === null;

  // Keep the shared body in step with every valid change, so "Quelltext" shows the same report
  const emitted = useRef(def.mdx);
  useEffect(() => {
    if (!valid || !eff) return;
    const next = analysisToMdx(eff);
    if (next !== emitted.current) {
      emitted.current = next;
      onMdxChange(next);
    }
  }, [eff, valid, onMdxChange]);

  // The body was changed in "Quelltext": show that report here
  useEffect(() => {
    if (mdx === emitted.current) return;
    emitted.current = mdx;
    const parsed = analysisFromMdx(mdx);
    setAnalysis(parsed ?? (isStarter(mdx) ? EMPTY : null));
    setChartChosen(parsed !== null);
  }, [mdx]);

  // Members for the filter pickers
  useEffect(() => {
    if (!cube) return;
    let stale = false;
    fetch(`/api/cubes/${encodeURIComponent(cube.id)}/members`)
      .then((r) => (r.ok ? r.json() : { members: {} }))
      .then((d: { members?: Members }) => !stale && setMembers(d.members ?? {}))
      .catch(() => !stale && setMembers({}));
    return () => {
      stale = true;
    };
  }, [cube]);

  // Live result: runs on the server shortly after every change
  const queryKey = valid && eff ? JSON.stringify([eff.cube, eff.query]) : "";
  useEffect(() => {
    if (!queryKey || !eff) {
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
        body: JSON.stringify({ cube: eff.cube, query: eff.query }),
      })
        .then(async (r) => ({ ok: r.ok, data: (await r.json().catch(() => null)) as { result?: CubeResult; source?: string; sourceLabel?: string; error?: string } | null }))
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
    // eslint-disable-next-line react-hooks/exhaustive-deps -- queryKey covers eff
  }, [queryKey]);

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

  function update(change: (a: Analysis) => Analysis) {
    setAnalysis((a) => (a ? change(a) : a));
  }

  function setQuery(change: (q: CubeQuery) => CubeQuery) {
    update((a) => ({ ...a, query: change(a.query) }));
  }

  function chooseCube(id: string) {
    if (analysis?.cube === id) return;
    setAnalysis({ ...EMPTY, cube: id });
    setChartChosen(false);
    setOpenFilter(null);
    setMembers({});
  }

  /** A sensible chart for the fields, as long as the author has not picked one. */
  function autoChart(q: CubeQuery, c: CubeDef): ChartKind {
    if (q.rows.length === 0) return q.columns.length ? "bar" : "kpi";
    const first = c.dimensions.find((d) => d.key === q.rows[0]);
    if (q.columns.length) return first?.kind === "time" ? "line" : "stacked";
    return first?.kind === "time" ? "line" : "bar";
  }

  function place(field: Field, to: Shelf, from?: Shelf) {
    // quick successive clicks arrive before the next render: build on the latest state
    const analysis = latest.current;
    if (!analysis || !cube) return;
    if (SHELF[to].accepts !== field.kind) {
      flash(field.kind === "measure" ? "Kennzahlen gehören in „Werte“." : "Dimensionen gehören in „Zeilen“, „Spalten“ oder „Filter“.");
      return;
    }
    const q = analysis.query;
    let next: CubeQuery = q;
    const k = field.key;
    if (to === "values") {
      if (q.measures.includes(k)) return;
      if (q.measures.length >= 8) return flash("Mehr als 8 Kennzahlen sind nicht möglich.");
      next = { ...q, measures: [...q.measures, k] };
    } else if (to === "filters") {
      if (!q.filters.some((f) => f.dim === k)) next = { ...q, filters: [...q.filters, { dim: k, members: [] }] };
      setOpenFilter(k);
    } else {
      // a dimension sits on the rows OR on the columns
      let rows = q.rows.filter((d) => d !== k);
      let columns = q.columns.filter((d) => d !== k);
      if (to === "rows") {
        if (rows.length >= 2) {
          flash("Mehr als 2 Zeilen-Dimensionen sind nicht möglich – die letzte wurde ersetzt.");
          rows = rows.slice(0, 1);
        }
        rows = [...rows, k];
      } else {
        columns = [k];
      }
      next = { ...q, rows, columns };
    }
    if (from === "filters" && to !== "filters") next = { ...next, filters: next.filters.filter((f) => f.dim !== k) };
    const chart = chartChosen ? analysis.chart : autoChart(next, cube);
    setAnalysis({ ...analysis, query: next, chart });
    latest.current = { ...analysis, query: next, chart };
  }

  function removeFrom(shelf: Shelf, key: string) {
    if (!analysis || !cube) return;
    const q = analysis.query;
    const next: CubeQuery =
      shelf === "values"
        ? { ...q, measures: q.measures.filter((m) => m !== key), sort: q.sort?.by === key ? undefined : q.sort }
        : shelf === "rows"
          ? { ...q, rows: q.rows.filter((d) => d !== key) }
          : shelf === "columns"
            ? { ...q, columns: [] }
            : { ...q, filters: q.filters.filter((f) => f.dim !== key) };
    if (shelf === "filters" && openFilter === key) setOpenFilter(null);
    setAnalysis({ ...analysis, query: next, chart: chartChosen ? analysis.chart : autoChart(next, cube) });
  }

  function onDragStart(e: DragStartEvent) {
    setDragging((e.active.data.current as DragData) ?? null);
  }

  function onDragEnd(e: DragEndEvent) {
    const data = e.active.data.current as DragData | undefined;
    setDragging(null);
    const to = e.over?.id as Shelf | undefined;
    if (!data || !to || to === data.from) return;
    place(data.field, to, data.from);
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
        <span className={`badge ${isDraft ? "draft" : "published"}`}>{isDraft ? "Entwurf" : "Veröffentlicht"}</span>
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
              onClick={() => window.confirm("Den bisherigen Inhalt durch eine neue Auswertung ersetzen?") && setAnalysis(EMPTY)}
            >
              Neu im Baukasten beginnen
            </button>
          </div>
        </div>
      </div>
    );
  }

  const needle = search.trim().toLowerCase();
  const match = (f: { label: string; description?: string }) => !needle || f.label.toLowerCase().includes(needle) || (f.description ?? "").toLowerCase().includes(needle);
  const measures = cube ? cube.measures.filter((m) => !m.hidden && match(m)) : [];
  const dimGroups = new Map<string, CubeDimension[]>();
  for (const d of cube?.dimensions ?? []) {
    if (!match(d)) continue;
    const g = d.group ?? "Weitere";
    dimGroups.set(g, [...(dimGroups.get(g) ?? []), d]);
  }
  const q = analysis.query;
  const dimLabel = (k: string) => cube?.dimensions.find((d) => d.key === k)?.label ?? k;
  const measureOf = (k: string): CubeMeasure | undefined => cube?.measures.find((m) => m.key === k);
  const sortValue = q.sort ? `${q.sort.by}:${q.sort.dir}` : "";

  return (
    <DndContext sensors={sensors} onDragStart={onDragStart} onDragEnd={onDragEnd} onDragCancel={() => setDragging(null)}>
      <div className="rb">
        {header}
        <div className="rb-body">
          {/* ── Left: data area and fields ───────────────────────────────── */}
          <aside className="rb-fields" aria-label="Daten">
            <div className="rb-label">1 · Cube</div>
            <div className="rb-cubes" role="radiogroup" aria-label="Cube">
              {cubes.map((c) => (
                <button key={c.id} type="button" role="radio" aria-checked={c.id === analysis.cube} className="rb-cube" onClick={() => chooseCube(c.id)}>
                  <b>
                    {c.label}
                    {c.perPerson && <span className="rb-tag">Personendaten</span>}
                  </b>
                  <small>{c.description}</small>
                </button>
              ))}
            </div>

            {cube && (
              <>
                <p className="rb-origin">
                  Quelle: <b>{cube.source?.label ?? "–"}</b> ·{" "}
                  <a className="linkbtn" href={`/data/${cube.id}`} target="_blank" rel="noreferrer">
                    Zuordnung ansehen
                  </a>
                </p>
                <div className="rb-label">2 · Felder</div>
                <input className="rb-search" type="search" value={search} placeholder="Felder durchsuchen …" aria-label="Felder durchsuchen" onChange={(e) => setSearch(e.target.value)} />
                <div className="rb-fieldlist">
                  <div className="rb-group">Kennzahlen</div>
                  {measures.map((m) => (
                    <FieldItem
                      key={m.key}
                      field={{ kind: "measure", key: m.key }}
                      label={m.label}
                      description={[m.description, m.calculated ? `Berechnet: ${m.calculated}` : m.from ? `Quelle: ${m.from}` : ""].filter(Boolean).join(" · ")}
                      used={q.measures.includes(m.key)}
                      onAdd={() => (q.measures.includes(m.key) ? removeFrom("values", m.key) : place({ kind: "measure", key: m.key }, "values"))}
                    />
                  ))}
                  {[...dimGroups.entries()].map(([group, dims]) => (
                    <div key={group}>
                      <div className="rb-group">{group}</div>
                      {dims.map((d) => (
                        <FieldItem
                          key={d.key}
                          field={{ kind: "dimension", key: d.key }}
                          label={d.label}
                          description={[d.description, d.from ? `Quelle: Spalte ${d.from}` : ""].filter(Boolean).join(" · ")}
                          used={q.rows.includes(d.key) || q.columns.includes(d.key)}
                          onAdd={() => place({ kind: "dimension", key: d.key }, "rows")}
                          onColumns={() => place({ kind: "dimension", key: d.key }, "columns")}
                          onFilter={() => place({ kind: "dimension", key: d.key }, "filters")}
                        />
                      ))}
                    </div>
                  ))}
                  {measures.length === 0 && dimGroups.size === 0 && <p className="empty">Kein Feld passt zu „{search}“.</p>}
                </div>
              </>
            )}
          </aside>

          {/* ── Right: shelves and result ────────────────────────────────── */}
          <section className="rb-main">
            {!cube ? (
              <div className="rb-start">
                <h3>Womit möchtest du beginnen?</h3>
                <p className="empty">Wähle links einen Cube – oder starte mit einer Vorlage und passe sie an.</p>
                <div className="rb-templates">
                  {TEMPLATES.map((t) => (
                    <button
                      key={t.title}
                      type="button"
                      className="rb-template"
                      onClick={() => {
                        setAnalysis({ ...t.analysis, title: t.title });
                        setChartChosen(true);
                        if (!meta.title.trim() || meta.title === "Neuer Report") onMetaChange({ title: t.title });
                      }}
                    >
                      <ChartIcon kind={t.analysis.chart} />
                      <b>{t.title}</b>
                      <small>{t.text}</small>
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <>
                <div className="rb-label">3 · Aufbau</div>
                <div className="rb-shelves">
                  <ShelfZone id="values" dragging={dragging}>
                    {q.measures.map((k) => (
                      <Chip key={k} shelf="values" field={{ kind: "measure", key: k }} label={measureOf(k)?.label ?? k} onRemove={() => removeFrom("values", k)} />
                    ))}
                  </ShelfZone>
                  <ShelfZone id="rows" dragging={dragging}>
                    {q.rows.map((k) => (
                      <Chip key={k} shelf="rows" field={{ kind: "dimension", key: k }} label={dimLabel(k)} onRemove={() => removeFrom("rows", k)} />
                    ))}
                  </ShelfZone>
                  <ShelfZone id="columns" dragging={dragging}>
                    {q.columns.map((k) => (
                      <Chip key={k} shelf="columns" field={{ kind: "dimension", key: k }} label={dimLabel(k)} onRemove={() => removeFrom("columns", k)} />
                    ))}
                  </ShelfZone>
                  <ShelfZone id="filters" dragging={dragging}>
                    {q.filters.map((f) => {
                      const all = members[f.dim] ?? [];
                      const names = f.members.map((m) => all.find((x) => x.key === m)?.label ?? m);
                      const text = names.length === 0 ? "alle" : names.length <= 2 ? names.join(", ") : `${names[0]} +${names.length - 1}`;
                      return (
                        <div key={f.dim} className="rb-filter">
                          <Chip
                            shelf="filters"
                            field={{ kind: "dimension", key: f.dim }}
                            label={`${dimLabel(f.dim)}: ${text}`}
                            onClick={() => setOpenFilter(openFilter === f.dim ? null : f.dim)}
                            onRemove={() => removeFrom("filters", f.dim)}
                          />
                          {openFilter === f.dim && (
                            <FilterPicker
                              title={dimLabel(f.dim)}
                              options={all}
                              selected={f.members}
                              onChange={(next) => setQuery((cur) => ({ ...cur, filters: cur.filters.map((x) => (x.dim === f.dim ? { ...x, members: next } : x)) }))}
                              onClose={() => setOpenFilter(null)}
                            />
                          )}
                        </div>
                      );
                    })}
                  </ShelfZone>
                </div>
                {hint && (
                  <p className="rb-hint" role="status">
                    {hint}
                  </p>
                )}

                <div className="rb-label">4 · Darstellung</div>
                <div className="rb-toolbar">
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
                          update((a) => ({ ...a, chart: k }));
                        }}
                      >
                        <ChartIcon kind={k} />
                        <span>{CHART_LABEL[k]}</span>
                      </button>
                    ))}
                  </div>
                  <div className="rb-options">
                    <label>
                      Sortierung
                      <select
                        className="select"
                        value={sortValue}
                        onChange={(e) => {
                          const [by, dir] = e.target.value.split(":");
                          setQuery((cur) => ({ ...cur, sort: by ? { by, dir: dir as "asc" | "desc" } : undefined }));
                        }}
                      >
                        <option value="">Standard</option>
                        {q.measures.flatMap((k) => [
                          <option key={`${k}:desc`} value={`${k}:desc`}>
                            {measureOf(k)?.label} – größte zuerst
                          </option>,
                          <option key={`${k}:asc`} value={`${k}:asc`}>
                            {measureOf(k)?.label} – kleinste zuerst
                          </option>,
                        ])}
                        <option value="label:asc">Name A–Z</option>
                      </select>
                    </label>
                    <label>
                      Anzahl
                      <select className="select" value={q.limit ?? ""} onChange={(e) => setQuery((cur) => ({ ...cur, limit: e.target.value ? Number(e.target.value) : undefined }))}>
                        <option value="">Alle Zeilen</option>
                        {[5, 10, 20, 50].map((n) => (
                          <option key={n} value={n}>
                            Erste {n}
                          </option>
                        ))}
                      </select>
                    </label>
                    {analysis.chart !== "table" && (
                      <label className="rb-check">
                        <input type="checkbox" checked={analysis.showTable} onChange={(e) => update((a) => ({ ...a, showTable: e.target.checked }))} />
                        Tabelle darunter
                      </label>
                    )}
                  </div>
                </div>

                <div className="card rb-result" data-loading={loading || undefined}>
                  <input
                    className="rb-result-title"
                    value={analysis.title ?? ""}
                    maxLength={120}
                    placeholder={cube.label}
                    aria-label="Überschrift der Auswertung"
                    onChange={(e) => update((a) => ({ ...a, title: e.target.value }))}
                  />
                  {!valid ? (
                    <div className="rb-placeholder">
                      <b>{error}</b>
                      <span>Klicke links auf eine Kennzahl oder ziehe sie in „Werte“. Mit einer Dimension in „Zeilen“ teilst du die Zahl auf.</span>
                    </div>
                  ) : queryError ? (
                    <div className="rb-placeholder err">
                      <b>{queryError}</b>
                    </div>
                  ) : result ? (
                    <>
                      <CubeView result={result.result} chart={analysis.chart} height={340} />
                      {analysis.chart !== "table" && analysis.showTable && result.result.rows.length > 0 && <CubeTable result={result.result} />}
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
        {dragging && (
          <span className={`rb-chip ${dragging.field.kind} overlay`}>
            {dragging.field.kind === "measure" ? (measureOf(dragging.field.key)?.label ?? dragging.field.key) : dimLabel(dragging.field.key)}
          </span>
        )}
      </DragOverlay>
    </DndContext>
  );
}

/** A new report starts with the starter text of the source editor or with nothing. */
function isStarter(mdx: string): boolean {
  const body = mdx.trim();
  return body === "" || (body.startsWith('<KpiBand horizon="day" />') && body.includes("Baustein einfügen"));
}

function FieldItem({
  field,
  label,
  description,
  used,
  onAdd,
  onColumns,
  onFilter,
}: {
  field: Field;
  label: string;
  description?: string;
  used: boolean;
  onAdd: () => void;
  onColumns?: () => void;
  onFilter?: () => void;
}) {
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({ id: `field:${field.kind}:${field.key}`, data: { field } satisfies DragData });
  return (
    <div ref={setNodeRef} className={`rb-field ${field.kind}${used ? " used" : ""}${isDragging ? " dragging" : ""}`} title={description}>
      <button type="button" className="rb-field-main" {...listeners} {...attributes} onClick={onAdd}>
        <i aria-hidden="true" />
        <span>{label}</span>
      </button>
      {field.kind === "dimension" && (
        <span className="rb-field-actions">
          <button type="button" title="In Zeilen" aria-label={`${label} in Zeilen`} onClick={onAdd}>
            Zeilen
          </button>
          <button type="button" title="In Spalten" aria-label={`${label} in Spalten`} onClick={onColumns}>
            Spalten
          </button>
          <button type="button" title="Als Filter" aria-label={`${label} als Filter`} onClick={onFilter}>
            Filter
          </button>
        </span>
      )}
    </div>
  );
}

function ShelfZone({ id, dragging, children }: { id: Shelf; dragging: DragData | null; children: React.ReactNode }) {
  const { setNodeRef, isOver } = useDroppable({ id });
  const accepts = dragging ? SHELF[id].accepts === dragging.field.kind : false;
  const empty = !children || (Array.isArray(children) && children.length === 0);
  return (
    <div ref={setNodeRef} className={`rb-shelf${accepts ? " accepts" : ""}${isOver && accepts ? " over" : ""}${dragging && !accepts ? " rejects" : ""}`}>
      <div className="rb-shelf-label">{SHELF[id].label}</div>
      <div className="rb-shelf-chips">{empty ? <span className="rb-shelf-hint">{SHELF[id].hint}</span> : children}</div>
    </div>
  );
}

function Chip({ shelf, field, label, onRemove, onClick }: { shelf: Shelf; field: Field; label: string; onRemove: () => void; onClick?: () => void }) {
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: `chip:${shelf}:${field.key}`,
    data: { field, from: shelf } satisfies DragData,
    disabled: field.kind === "measure",
  });
  return (
    <span ref={setNodeRef} className={`rb-chip ${field.kind}${isDragging ? " dragging" : ""}`}>
      <button type="button" className="rb-chip-label" {...listeners} {...attributes} onClick={onClick}>
        {label}
      </button>
      <button type="button" className="rb-chip-x" aria-label={`${label} entfernen`} onClick={onRemove}>
        ×
      </button>
    </span>
  );
}

function FilterPicker({
  title,
  options,
  selected,
  onChange,
  onClose,
}: {
  title: string;
  options: { key: string; label: string }[];
  selected: string[];
  onChange: (next: string[]) => void;
  onClose: () => void;
}) {
  const [text, setText] = useState("");
  const shown = options.filter((o) => o.label.toLowerCase().includes(text.trim().toLowerCase()));
  return (
    <div className="rb-picker" role="dialog" aria-label={`Filter ${title}`}>
      <div className="rb-picker-head">
        <b>{title}</b>
        <button type="button" className="linkbtn" onClick={() => onChange([])}>
          Alle
        </button>
      </div>
      {options.length > 8 && <input className="rb-search" type="search" value={text} placeholder="Suchen …" onChange={(e) => setText(e.target.value)} />}
      <div className="rb-picker-list">
        {shown.map((o) => (
          <label key={o.key}>
            <input
              type="checkbox"
              checked={selected.includes(o.key)}
              onChange={(e) => onChange(e.target.checked ? [...selected, o.key] : selected.filter((k) => k !== o.key))}
            />
            {o.label}
          </label>
        ))}
        {shown.length === 0 && <p className="empty">Keine Werte.</p>}
      </div>
      <div className="rb-picker-foot">
        <span>{selected.length === 0 ? "Kein Filter – alle Werte" : `${selected.length} ausgewählt`}</span>
        <button type="button" className="btn small" onClick={onClose}>
          Fertig
        </button>
      </div>
    </div>
  );
}
