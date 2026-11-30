"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { ChartIcon } from "@/components/report/ChartIcon";
import { HOME_SECTIONS } from "@/lib/dashboard/home-sections";
import { useHomeEdit } from "./HomeEdit";
import { NEW_TILE, REPORT_DRAG, TileGrid, bottomOf, newTileId, useBoardLayout, type AvailableReport, type BoardTile, type Placed } from "./TileGrid";

/**
 * The person's own part of the start page ("Meine Reports"): published reports
 * they may see, arranged on the grid of the dashboards (`TileGrid`).
 *
 * "Startseite anpassen" opens the edit mode: the grid cells appear and a sidebar
 * on the right lists every report that is released to this person. A report is
 * dragged from the sidebar onto the grid (it lands under the pointer) or added
 * with "+" at the end. The fixed sections below can be removed in the same mode
 * (HomeSection); removed ones are listed in the sidebar to put them back. The
 * sidebar collapses to a slim tab. Every change is saved at once, only for this
 * person (PUT /api/home, via HomeEditProvider).
 */
export function HomeBoard({ tiles, available }: { tiles: BoardTile[]; available: AvailableReport[] }) {
  const { editing, setEditing, hidden, show, busy, error, save } = useHomeEdit();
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
    void save({ tiles: next }, refresh);
  }

  function add(report: string) {
    void arrange([...layout, { id: newTileId(), report, x: 0, y: bottomOf(layout), ...NEW_TILE }], true);
  }

  const onPage = new Set(layout.map((t) => t.report));
  const removed = HOME_SECTIONS.filter((s) => hidden.includes(s.key));
  const needle = search.trim().toLowerCase();
  const shown = needle ? available.filter((r) => `${r.title} ${r.cubeLabel ?? ""}`.toLowerCase().includes(needle)) : available;

  // Nothing arranged yet and not editing: one quiet line instead of an empty section
  if (!editing && layout.length === 0) {
    return (
      <div className="hb-invite">
        <span>Stelle dir deine Startseite zusammen: Reports, die für dich freigegeben sind, frei angeordnet wie in einem Dashboard. Bereiche, die du nicht brauchst, kannst du entfernen.</span>
        <button type="button" className="btn small" onClick={() => setEditing(true)}>
          Startseite anpassen
        </button>
      </div>
    );
  }

  return (
    <section className="zone hb" id="meine" data-busy={busy || undefined}>
      <div className="zone-h">
        <h2>Meine Reports</h2>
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
      </div>

      <TileGrid
        tiles={tiles}
        layout={layout}
        editing={editing}
        busy={busy}
        onLayout={arrange}
        emptyHint="Ziehe einen Report aus der Liste rechts hierher – er landet dort, wo du ihn loslässt."
      />

      {editing && (
        <aside className={`hb-side${open ? " open" : ""}`} aria-label="Reports für die Startseite">
          <button type="button" className="hb-toggle" aria-expanded={open} title={open ? "Liste einklappen" : "Reports anzeigen"} onClick={() => setOpen(!open)}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d={open ? "M9 6l6 6-6 6" : "M15 6l-6 6 6 6"} />
            </svg>
            {!open && <span>Reports</span>}
          </button>
          {open && (
            <div className="hb-side-body">
              {removed.length > 0 && (
                <div className="hb-side-group">
                  <h3>Entfernte Bereiche</h3>
                  <ul className="hb-list">
                    {removed.map((s) => (
                      <li key={s.key} className="static">
                        <span className="hb-item-text">
                          <b>{s.label}</b>
                          <small>Erscheint wieder an seiner Stelle</small>
                        </span>
                        <button type="button" className="hb-add" aria-label={`${s.label} wieder anzeigen`} title="Wieder auf die Startseite" disabled={busy} onClick={() => show(s.key)}>
                          +
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              <div className="hb-side-head">
                <h3>Reports</h3>
                <p className="hint-text">In das Raster ziehen oder mit „+“ ans Ende setzen. Du siehst nur Reports, die für dich freigegeben sind.</p>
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
