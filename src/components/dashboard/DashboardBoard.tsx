"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { PageHead } from "@/components/PageHead";
import { NEW_TILE, TileGrid, bottomOf, newTileId, useBoardLayout, type AvailableReport, type BoardTile, type Placed } from "./TileGrid";

export type { AvailableReport, BoardTile } from "./TileGrid";

/**
 * A dashboard: saved reports placed on the shared tile grid (`TileGrid`).
 * Viewing shows the reports; "Bearbeiten" turns the page into an editor with
 * title, description and "+ Report hinzufügen". Every change is saved at once.
 */
export function DashboardBoard({
  slug,
  title,
  description,
  tiles,
  available,
  canEdit,
  back = { href: "/dashboards", label: "Alle Dashboards" },
}: {
  slug: string;
  title: string;
  description: string;
  tiles: BoardTile[];
  available: AvailableReport[];
  canEdit: boolean;
  /** Where "back" leads: the space the dashboard is in, or the overview. */
  back?: { href: string; label: string };
}) {
  const router = useRouter();
  const [editing, setEditing] = useState(canEdit && tiles.length === 0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState(title);
  const [text, setText] = useState(description);
  const [pick, setPick] = useState("");
  const [layout, setLayout] = useBoardLayout(tiles);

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

  function arrange(next: Placed[], refresh: boolean) {
    setLayout(next);
    void put({ tiles: next }, refresh);
  }

  function add() {
    if (!pick) return;
    arrange([...layout, { id: newTileId(), report: pick, x: 0, y: bottomOf(layout), ...NEW_TILE }], true);
    setPick("");
  }

  async function remove() {
    if (!window.confirm(`Dashboard „${title}“ löschen? Die Reports bleiben erhalten.`)) return;
    const res = await fetch(`/api/dashboards/${slug}`, { method: "DELETE" });
    if (res.ok) window.location.href = back.href;
    else setError((((await res.json().catch(() => null)) as { error?: string } | null)?.error) ?? "Löschen fehlgeschlagen.");
  }

  const head = editing ? (
    <PageHead
      back={back}
      title="Dashboard bearbeiten"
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
      back={back}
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
              {layout.length > 0 && <p className="dm-muted">Kachel an der Titelzeile ziehen, um sie zu verschieben. An der Ecke unten rechts ziehen, um die Größe zu ändern.</p>}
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
        <TileGrid tiles={tiles} layout={layout} editing={editing} busy={busy} onLayout={arrange} emptyHint="Füge oben einen Report hinzu. Er erscheint als Kachel auf diesem Raster." />
      )}
    </div>
  );
}
