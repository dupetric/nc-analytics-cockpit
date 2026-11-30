"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { PageHead } from "@/components/PageHead";
import { ChartIcon } from "@/components/report/ChartIcon";
import { CubeView } from "@/components/report/CubeView";
import type { CubeResult } from "@/lib/cube/engine";
import type { AxisOptions, ChartKind } from "@/lib/report/editor/builder/spec";
import { renderMarkdown } from "@/lib/report/markdown";

/**
 * A dashboard: saved reports placed on a grid of 12 columns.
 *
 * Viewing shows the reports. "Bearbeiten" turns the page into an editor: the grid
 * cells appear behind the tiles, a tile is moved by dragging its title bar and
 * resized by dragging its lower right corner. While dragged a tile is
 * half-transparent and an outline shows where it will land; tiles in the way move
 * down. Every change is saved at once.
 *
 * On narrow screens the tiles are stacked in reading order and cannot be arranged.
 */

export type BoardTile = {
  id: string;
  report: string;
  x: number;
  y: number;
  w: number;
  h: number;
  /** null = the report no longer exists or is not visible to this viewer. */
  title: string | null;
  /** Markdown description of the report */
  description?: string;
  chart?: ChartKind;
  /** the chart options of the report (eazyBI: data labels, axes) */
  labels?: boolean;
  axis?: AxisOptions;
  result?: CubeResult;
  error?: string;
  /** Reports written as text cannot be shown as a tile; they are linked instead. */
  linkOnly?: boolean;
};

export type AvailableReport = { slug: string; title: string; chart?: ChartKind; cubeLabel?: string };

type Box = { x: number; y: number; w: number; h: number };
type Placed = Box & { id: string; report: string };
type Drag = { id: string; mode: "move" | "resize"; startX: number; startY: number; from: Box; to: Box; dx: number; dy: number };

const COLS = 12;
const ROW = 72;
const GAP = 12;
const MIN_W = 3;
const MIN_H = 2;
const NARROW = 760;

function overlaps(a: Box, b: Box): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

/** Puts `moved` where it was dropped and moves every tile in its way further down. */
function settle(tiles: Placed[], moved: Placed): Placed[] {
  const done: Placed[] = [moved];
  const rest = tiles.filter((t) => t.id !== moved.id).sort((a, b) => a.y - b.y || a.x - b.x);
  for (const t of rest) {
    const next = { ...t };
    while (done.some((d) => overlaps(d, next))) next.y++;
    done.push(next);
  }
  return tiles.map((t) => done.find((d) => d.id === t.id)!);
}

export function DashboardBoard({
  slug,
  title,
  description,
  tiles,
  available,
  canEdit,
}: {
  slug: string;
  title: string;
  description: string;
  tiles: BoardTile[];
  available: AvailableReport[];
  canEdit: boolean;
}) {
  const router = useRouter();
  const [editing, setEditing] = useState(canEdit && tiles.length === 0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState(title);
  const [text, setText] = useState(description);
  const [pick, setPick] = useState("");
  const [drag, setDrag] = useState<Drag | null>(null);
  const [width, setWidth] = useState(0);
  // tiles only glide to a new place after the first layout, not on page load
  const [ready, setReady] = useState(false);
  const grid = useRef<HTMLDivElement>(null);
  // the drag as of the last render, for the pointer-up handler
  const latest = useRef<Drag | null>(null);
  latest.current = drag;

  // The arrangement lives here while editing; the server sends a new one after add/remove
  const [layout, setLayout] = useState<Placed[]>(() => tiles.map(({ id, report, x, y, w, h }) => ({ id, report, x, y, w, h })));
  const serverKey = tiles.map((t) => `${t.id}:${t.x}:${t.y}:${t.w}:${t.h}`).join("|");
  useEffect(() => {
    setLayout(tiles.map(({ id, report, x, y, w, h }) => ({ id, report, x, y, w, h })));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- serverKey stands for the tiles
  }, [serverKey]);

  useEffect(() => {
    const node = grid.current;
    if (!node) return;
    const ro = new ResizeObserver(() => setWidth(node.clientWidth));
    ro.observe(node);
    setWidth(node.clientWidth);
    const frame = requestAnimationFrame(() => requestAnimationFrame(() => setReady(true)));
    return () => {
      ro.disconnect();
      cancelAnimationFrame(frame);
    };
  }, []);

  const narrow = width > 0 && width < NARROW;
  const col = width > 0 ? (width - GAP * (COLS - 1)) / COLS : 0;
  const px = (b: Box) => ({ left: b.x * (col + GAP), top: b.y * (ROW + GAP), width: b.w * col + (b.w - 1) * GAP, height: b.h * ROW + (b.h - 1) * GAP });
  const byId = useMemo(() => new Map(tiles.map((t) => [t.id, t])), [tiles]);
  const bottom = layout.reduce((m, t) => Math.max(m, t.y + t.h), 0);
  const rows = Math.max(bottom, drag ? drag.to.y + drag.to.h : 0) + (editing ? 3 : 0);

  async function put(patch: { title?: string; description?: string; tiles?: Placed[] }, refresh: boolean) {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/dashboards/${slug}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(patch) });
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as { error?: string } | null;
        setError(data?.error ?? "Speichern fehlgeschlagen.");
        return;
      }
      if (refresh) router.refresh();
    } catch {
      setError("Netzwerkfehler beim Speichern.");
    } finally {
      setBusy(false);
    }
  }

  function add() {
    if (!pick) return;
    const id = Math.random().toString(36).slice(2, 10).padEnd(4, "0");
    void put({ tiles: [...layout, { id, report: pick, x: 0, y: bottom, w: 6, h: 4 }] }, true);
    setPick("");
  }

  async function remove() {
    if (!window.confirm(`Dashboard „${title}“ löschen? Die Reports bleiben erhalten.`)) return;
    const res = await fetch(`/api/dashboards/${slug}`, { method: "DELETE" });
    if (res.ok) window.location.href = "/dashboards";
    else setError((((await res.json().catch(() => null)) as { error?: string } | null)?.error) ?? "Löschen fehlgeschlagen.");
  }

  // ── Dragging: move by the title bar, resize by the corner ──────────────────
  function begin(e: React.PointerEvent, tile: Placed, mode: Drag["mode"]) {
    if (!editing || narrow || e.button !== 0) return;
    e.preventDefault();
    const from = { x: tile.x, y: tile.y, w: tile.w, h: tile.h };
    setDrag({ id: tile.id, mode, startX: e.clientX, startY: e.clientY, from, to: from, dx: 0, dy: 0 });
  }

  useEffect(() => {
    if (!drag) return;
    const stepX = col + GAP;
    const stepY = ROW + GAP;
    const move = (e: PointerEvent) => {
      setDrag((d) => {
        if (!d) return d;
        const dx = e.clientX - d.startX;
        const dy = e.clientY - d.startY;
        const cx = Math.round(dx / stepX);
        const cy = Math.round(dy / stepY);
        const to =
          d.mode === "move"
            ? { ...d.from, x: Math.min(Math.max(0, d.from.x + cx), COLS - d.from.w), y: Math.max(0, d.from.y + cy) }
            : { ...d.from, w: Math.min(Math.max(MIN_W, d.from.w + cx), COLS - d.from.x), h: Math.max(MIN_H, d.from.h + cy) };
        return { ...d, dx, dy, to };
      });
    };
    const end = () => {
      const d = latest.current;
      setDrag(null);
      if (d && (d.to.x !== d.from.x || d.to.y !== d.from.y || d.to.w !== d.from.w || d.to.h !== d.from.h)) {
        const current = layout.find((t) => t.id === d.id)!;
        const next = settle(layout, { ...current, ...d.to });
        setLayout(next);
        void put({ tiles: next }, false);
      }
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one listener set per drag
  }, [drag?.id, drag?.mode, col]);

  const ordered = narrow ? [...layout].sort((a, b) => a.y - b.y || a.x - b.x) : layout;

  const head = editing ? (
    <PageHead
      back={{ href: "/dashboards", label: "Alle Dashboards" }}
      title="Dashboard bearbeiten"
      lede="Änderungen werden sofort gespeichert."
      actions={
        <>
          <button type="button" className="btn danger" disabled={busy} onClick={() => void remove()}>
            Dashboard löschen
          </button>
          <button type="button" className="btn primary" onClick={() => setEditing(false)}>
            Fertig
          </button>
        </>
      }
    />
  ) : (
    <PageHead
      back={{ href: "/dashboards", label: "Alle Dashboards" }}
      title={title}
      lede={description || undefined}
      actions={
        canEdit ? (
          <button type="button" className="btn" onClick={() => setEditing(true)}>
            Bearbeiten
          </button>
        ) : undefined
      }
    />
  );

  return (
    <div className="db" data-busy={busy || undefined}>
      {head}
      {canEdit && (editing || error) && (
        <div className="db-bar">
          {editing && (
            <>
              <input className="rb-title" value={name} maxLength={160} aria-label="Titel des Dashboards" onChange={(e) => setName(e.target.value)} onBlur={() => name.trim() && name !== title && void put({ title: name }, true)} />
              <input
                className="rb-desc"
                value={text}
                maxLength={400}
                aria-label="Beschreibung"
                placeholder="Beschreibung hinzufügen (optional)"
                onChange={(e) => setText(e.target.value)}
                onBlur={() => text !== description && void put({ description: text }, true)}
              />
              <div className="db-add">
                <select className="select" value={pick} aria-label="Report auswählen" onChange={(e) => setPick(e.target.value)}>
                  <option value="">Report auswählen …</option>
                  {available.map((r) => (
                    <option key={r.slug} value={r.slug}>
                      {r.title}
                      {r.cubeLabel ? ` · ${r.cubeLabel}` : ""}
                    </option>
                  ))}
                </select>
                <button type="button" className="btn" disabled={!pick || busy} onClick={add}>
                  + Report hinzufügen
                </button>
              </div>
              {available.length === 0 && (
                <p className="dm-muted">
                  Es gibt noch keine veröffentlichten Reports. Erstelle unter <Link href="/reports">Reports</Link> eine Auswertung und veröffentliche sie;
                  danach kannst du sie hier hinzufügen.
                </p>
              )}
              {layout.length > 0 && !narrow && <p className="dm-muted">Kachel an der Titelzeile ziehen, um sie zu verschieben. An der Ecke unten rechts ziehen, um die Größe zu ändern.</p>}
            </>
          )}
          {error && (
            <p className="rb-state err" role="alert">
              {error}
            </p>
          )}
        </div>
      )}

      {layout.length === 0 && !editing ? (
        <div className="card db-empty">
          <h3>Dieses Dashboard ist noch leer</h3>
          <p className="empty">{canEdit ? "Über „Bearbeiten“ fügst du veröffentlichte Reports hinzu und ordnest sie an." : "Hier erscheinen Reports, sobald sie hinzugefügt wurden."}</p>
        </div>
      ) : (
        <div
          ref={grid}
          className={`db-grid${editing ? " editing" : ""}${narrow ? " narrow" : ""}${drag ? " dragging" : ""}${ready ? " ready" : ""}`}
          style={narrow ? undefined : { height: Math.max(rows, 1) * (ROW + GAP) - GAP }}
        >
          {/* the grid cells behind the tiles, only while editing */}
          {editing &&
            !narrow &&
            col > 0 &&
            Array.from({ length: rows * COLS }, (_, i) => <i key={i} className="db-cell" style={px({ x: i % COLS, y: Math.floor(i / COLS), w: 1, h: 1 })} aria-hidden="true" />)}

          {drag && col > 0 && <div className="db-target" style={px(drag.to)} aria-hidden="true" />}

          {ordered.map((place) => {
            const tile = byId.get(place.id);
            // nothing can be placed before the width of the grid is known
            if (!tile || width === 0) return null;
            const dragged = drag?.id === place.id ? drag : null;
            const box = px(dragged && dragged.mode === "resize" ? dragged.to : place);
            const style = narrow
              ? undefined
              : dragged && dragged.mode === "move"
                ? { ...box, transform: `translate(${dragged.dx}px, ${dragged.dy}px)` }
                : box;
            // room for the content inside the tile: its height minus title bar and padding
            const inner = Math.max(120, (narrow ? 320 : box.height) - (tile.description ? 124 : 100));
            return (
              <section key={place.id} className={`card db-tile${dragged ? " dragged" : ""}`} style={style}>
                <header onPointerDown={(e) => begin(e, place, "move")}>
                  <h3>{tile.title === null ? "Report nicht verfügbar" : editing ? tile.title : <a href={`/reports/${tile.report}`}>{tile.title}</a>}</h3>
                  {editing && (
                    <button
                      type="button"
                      className="db-remove"
                      title="Vom Dashboard entfernen"
                      aria-label={`${tile.title ?? "Kachel"} entfernen`}
                      disabled={busy}
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={() => void put({ tiles: layout.filter((t) => t.id !== place.id) }, true)}
                    >
                      ×
                    </button>
                  )}
                </header>
                {tile.description && <div className="sub">{renderMarkdown(tile.description)}</div>}
                <div className="db-content">
                  {tile.title === null ? (
                    <p className="empty">Der Report wurde gelöscht, zurückgezogen oder ist für dich nicht sichtbar.</p>
                  ) : tile.linkOnly ? (
                    <a className="db-link" href={`/reports/${tile.report}`}>
                      <ChartIcon kind="text" />
                      Dieser Report enthält mehrere Bausteine. Öffnen →
                    </a>
                  ) : tile.error ? (
                    <p className="empty">{tile.error}</p>
                  ) : tile.result && tile.chart ? (
                    <>
                      <CubeView result={tile.result} chart={tile.chart} height={inner} labels={tile.labels} axis={tile.axis} />
                    </>
                  ) : null}
                </div>
                {editing && !narrow && <span className="db-resize" title="Größe ändern" onPointerDown={(e) => begin(e, place, "resize")} />}
              </section>
            );
          })}
          {editing && layout.length === 0 && <p className="empty db-hint">Füge oben einen Report hinzu. Er erscheint als Kachel auf diesem Raster.</p>}
        </div>
      )}
    </div>
  );
}
