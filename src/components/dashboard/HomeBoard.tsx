"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { ChartIcon } from "@/components/report/ChartIcon";
import { HOME_SECTIONS, widgetRef, type HomeSectionKey } from "@/lib/dashboard/home-sections";
import { useHomeEdit } from "./HomeEdit";
import { NEW_TILE, REPORT_DRAG, TileGrid, bottomOf, newTileId, useBoardLayout, type AvailableReport, type BoardTile, type Placed } from "./TileGrid";

/**
 * The person's own start page below the question field: widgets (Aktuelle
 * Lage, Handlungsbedarf, Ticketfluss, Teamstatistik) and published reports
 * they may see, all as tiles of the dashboard grid (`TileGrid`).
 *
 * "Startseite anpassen" opens the edit mode: the grid cells appear and a sidebar
 * on the right ("Reports & Widgets") lists every widget and every report that is
 * released to this person. Both are dragged from the sidebar onto the grid (they
 * land under the pointer) or added with "+" at the end; a widget can be on the
 * page once. Tiles are moved, resized and removed the same way. The sidebar
 * collapses to a slim tab. Every change is saved at once, only for this person
 * (PUT /api/home, via HomeEditProvider).
 */
export function HomeBoard({
  tiles,
  available,
  widgets,
}: {
  tiles: BoardTile[];
  available: AvailableReport[];
  /** The widget contents, rendered by the page (Cockpit) with its live data. */
  widgets: Partial<Record<HomeSectionKey, React.ReactNode>>;
}) {
  const { editing, setEditing, busy, error, save } = useHomeEdit();
  const [open, setOpen] = useState(true);
  const [search, setSearch] = useState("");
  const [layout, setLayout] = useBoardLayout(tiles);

  // while editing, the page makes room for the sidebar, open or collapsed (see .home-editing in dashboards.css)
  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle("home-editing", editing && open);
    root.classList.toggle("home-editing-min", editing && !open);
    return () => root.classList.remove("home-editing", "home-editing-min");
  }, [editing, open]);

  function arrange(next: Placed[], refresh: boolean) {
    setLayout(next);
    void save(next, refresh);
  }

  function add(report: string) {
    void arrange([...layout, { id: newTileId(), report, x: 0, y: bottomOf(layout), ...NEW_TILE }], true);
  }

  function addWidget(key: HomeSectionKey) {
    const h = HOME_SECTIONS.find((s) => s.key === key)?.h ?? NEW_TILE.h;
    void arrange([...layout, { id: newTileId(), report: widgetRef(key), x: 0, y: bottomOf(layout), w: 12, h }], true);
  }

  const onPage = new Set(layout.map((t) => t.report));
  const needle = search.trim().toLowerCase();
  const shown = needle ? available.filter((r) => `${r.title} ${r.cubeLabel ?? ""}`.toLowerCase().includes(needle)) : available;

  // Nothing arranged and not editing: one quiet line instead of an empty grid
  if (!editing && layout.length === 0) {
    return (
      <div className="hb-invite">
        <span>Stelle dir deine Startseite zusammen: Widgets und Reports, die für dich freigegeben sind, frei angeordnet wie in einem Dashboard.</span>
        <button type="button" className="btn small" onClick={() => setEditing(true)}>
          Startseite anpassen
        </button>
      </div>
    );
  }

  return (
    <section className="zone hb" id="meine" data-busy={busy || undefined}>
      <div className="hb-actions">
        {error && (
          <span className="rb-state err" role="alert">
            {error}
          </span>
        )}
        {editing ? (
          <button type="button" className="btn small primary" onClick={() => setEditing(false)}>
            Fertig
          </button>
        ) : (
          <button type="button" className="btn small" onClick={() => setEditing(true)}>
            Startseite anpassen
          </button>
        )}
      </div>

      <TileGrid
        tiles={tiles}
        layout={layout}
        editing={editing}
        busy={busy}
        onLayout={arrange}
        widgets={widgets}
        emptyHint="Ziehe ein Widget oder einen Report aus der Liste rechts hierher – es landet dort, wo du es loslässt."
      />

      {editing && (
        <aside className={`hb-side${open ? " open" : ""}`} aria-label="Reports & Widgets für die Startseite">
          <button type="button" className="hb-toggle" aria-expanded={open} title={open ? "Liste einklappen" : "Reports & Widgets anzeigen"} onClick={() => setOpen(!open)}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d={open ? "M9 6l6 6-6 6" : "M15 6l-6 6 6 6"} />
            </svg>
            {!open && <span>Reports & Widgets</span>}
          </button>
          {open && (
            <div className="hb-side-body">
              <div className="hb-side-title">
                <h2>Reports & Widgets</h2>
                <p className="hint-text">In das Raster ziehen oder mit „+“ ans Ende setzen.</p>
              </div>
              <div className="hb-side-group">
                <h3>Widgets</h3>
                <ul className="hb-list">
                  {HOME_SECTIONS.map((s) => {
                    const placed = onPage.has(widgetRef(s.key));
                    return (
                      <li
                        key={s.key}
                        className={placed ? "static on" : undefined}
                        draggable={!placed}
                        onDragStart={(e) => {
                          e.dataTransfer.setData(REPORT_DRAG, widgetRef(s.key));
                          e.dataTransfer.effectAllowed = "copy";
                        }}
                        title={placed ? undefined : "In das Raster ziehen"}
                      >
                        <span className="hb-item-icon">
                          <ChartIcon kind="kpi" />
                        </span>
                        <span className="hb-item-text">
                          <b>{s.label}</b>
                          <small>{placed ? "Auf der Startseite" : "Widget"}</small>
                        </span>
                        {!placed && (
                          <button type="button" className="hb-add" aria-label={`${s.label} hinzufügen`} title="Ans Ende der Startseite setzen" disabled={busy} onClick={() => addWidget(s.key)}>
                            +
                          </button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </div>
              <div className="hb-side-head">
                <h3>Reports</h3>
                <p className="hint-text">Du siehst nur Reports, die für dich freigegeben sind.</p>
                <input className="field-input" type="search" value={search} placeholder="Reports durchsuchen …" aria-label="Reports durchsuchen" onChange={(e) => setSearch(e.target.value)} />
              </div>
              {available.length === 0 ? (
                <p className="empty-text hb-side-empty">
                  Für dich ist noch kein Report veröffentlicht. Reports entstehen unter <Link href="/reports">Reports</Link>.
                </p>
              ) : shown.length === 0 ? (
                <p className="empty-text hb-side-empty">Kein Report passt zu „{search}“.</p>
              ) : (
                <ul className="hb-list">
                  {shown.map((r) => (
                    <li
                      key={r.slug}
                      draggable
                      onDragStart={(e) => {
                        e.dataTransfer.setData(REPORT_DRAG, r.slug);
                        e.dataTransfer.effectAllowed = "copy";
                      }}
                      title="In das Raster ziehen"
                    >
                      <span className="hb-item-icon">
                        <ChartIcon kind={r.chart ?? "text"} />
                      </span>
                      <span className="hb-item-text">
                        <b>{r.title}</b>
                        <small>
                          {r.cubeLabel ?? "Report"}
                          {onPage.has(r.slug) ? " · auf der Startseite" : ""}
                        </small>
                      </span>
                      <button type="button" className="hb-add" aria-label={`${r.title} hinzufügen`} title="Ans Ende der Startseite setzen" disabled={busy} onClick={() => add(r.slug)}>
                        +
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </aside>
      )}
    </section>
  );
}
