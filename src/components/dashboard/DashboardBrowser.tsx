"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { ActionMenu, type ActionMenuItem } from "@/components/ActionMenu";
import { DashboardThumb } from "@/components/dashboard/DashboardThumb";
import { NameDialog } from "@/components/dashboard/NameDialog";
import { NewDashboardButton } from "@/components/dashboard/NewDashboardButton";
import { pillStyle, useSlidingPill } from "@/components/motion";
import { ViewSwitch, type View } from "@/components/ViewSwitch";
import { countLabel, matches, PREVIEW_COOKIE, VIEW_COOKIE } from "@/lib/dashboard/browse";
import type { PlacedTile } from "@/lib/dashboard/store";

/**
 * The Dashboards page: spaces (folders for dashboards) and dashboards, as tiles
 * with a preview or as a list – the same switch as on the Reports page.
 *
 * - Overview: the spaces first, then the dashboards that are in no space.
 * - Inside a space (`/dashboards?space=…`): only its dashboards, with a path back.
 * - A dashboard is put into a space by dragging it onto the space, or with
 *   "Move to space …" in its ⋯ menu; dragging it onto "Dashboards" in the path
 *   takes it out again.
 *
 * - "Vorschau" switches the preview of the tiles on and off; without it a tile
 *   shows the name only, like a report tile.
 * - The search field filters what is on this level; in the overview a space also
 *   stays when one of its dashboards matches.
 *
 * The page (server) decides what is shown; this component draws it and sends the
 * changes. View and preview are kept in cookies so the server knows them:
 * previews are only computed when they are shown.
 */

export type BrowserDashboard = {
  slug: string;
  title: string;
  description: string;
  ownerName: string;
  createdAt: string;
  updatedAt: string;
  placed: PlacedTile[];
};
/** `titles`: the titles of the dashboards in the space, for the search. */
export type BrowserSpace = { id: string; name: string; count: number; titles?: string[] };

const DAY = new Intl.DateTimeFormat("de-DE", { day: "2-digit", month: "2-digit", year: "numeric", timeZone: "Europe/Berlin" });
const WHEN = new Intl.DateTimeFormat("de-DE", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Europe/Berlin" });
const TOP = "";

function FolderIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className="rb-icon">
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
    </svg>
  );
}

/** The one symbol for all dashboards: a page of tiles. */
function DashboardIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className="rb-icon">
      <path d="M4 4h7v9H4zM13 4h7v5h-7zM13 11h7v9h-7zM4 15h7v5H4z" />
    </svg>
  );
}

/**
 * "Vorschau" on/off: the same control as the light/dark switch in the top bar (a
 * segmented control with a sliding highlight), a little smaller. Left: tiles with
 * the name only; right: tiles with the preview of the dashboard.
 */
function PreviewToggle({ preview, onChange }: { preview: boolean; onChange: (next: boolean) => void }) {
  const segRef = useRef<HTMLDivElement>(null);
  const pill = useSlidingPill(segRef, preview);
  const options = [
    {
      on: false,
      label: "Vorschau aus: nur die Namen",
      icon: (
        <svg viewBox="0 0 24 24" aria-hidden="true" className="rb-icon">
          <path d="M3 3l18 18M10.6 5.2A9.7 9.7 0 0 1 12 5c6 0 9.5 7 9.5 7a15.6 15.6 0 0 1-3 3.8M6.5 6.6A15.4 15.4 0 0 0 2.5 12S6 19 12 19a9.4 9.4 0 0 0 4.3-1M9.9 9.9a3 3 0 0 0 4.2 4.2" />
        </svg>
      ),
    },
    {
      on: true,
      label: "Vorschau an: Kacheln zeigen das Dashboard",
      icon: (
        <svg viewBox="0 0 24 24" aria-hidden="true" className="rb-icon">
          <path d="M2.5 12S6 5 12 5s9.5 7 9.5 7-3.5 7-9.5 7-9.5-7-9.5-7z" />
          <circle cx="12" cy="12" r="3" />
        </svg>
      ),
    },
  ];
  return (
    <div className="seg theme-toggle dbb-preview" role="group" aria-label="Vorschau" ref={segRef}>
      {pill && <span className="pill" aria-hidden="true" style={pillStyle(pill)} />}
      {options.map((o) => (
        <button key={String(o.on)} type="button" data-active={preview === o.on} aria-pressed={preview === o.on} aria-label={o.label} title={o.label} onClick={() => preview !== o.on && onChange(o.on)}>
          {o.icon}
        </button>
      ))}
    </div>
  );
}

/** "Move to space …": pick the space, or the top level. */
function MoveDialog({
  title,
  spaces,
  current,
  onClose,
  onSave,
}: {
  title: string;
  spaces: BrowserSpace[];
  current: string | null;
  onClose: () => void;
  onSave: (space: string | null) => Promise<string | null>;
}) {
  const [target, setTarget] = useState(current ?? TOP);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    const err = await onSave(target === TOP ? null : target);
    setBusy(false);
    if (err) setError(err);
    else onClose();
  }

  return (
    <div className="rp-overlay" role="presentation" onMouseDown={(e) => e.target === e.currentTarget && onClose()} onKeyDown={(e) => e.key === "Escape" && onClose()}>
      <form className="rp-dialog" role="dialog" aria-modal="true" aria-label="Move dashboard" onSubmit={(e) => void submit(e)}>
        <h3>Move dashboard</h3>
        <label>
          „{title}“ verschieben nach
          <select className="dm-input" value={target} autoFocus onChange={(e) => setTarget(e.target.value)}>
            <option value={TOP}>Dashboards (kein Space)</option>
            {spaces.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
        {error && (
          <p className="rb-state err" role="alert">
            {error}
          </p>
        )}
        <div className="rp-dialog-actions">
          <button type="button" className="btn small quiet" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn small primary" disabled={busy || target === (current ?? TOP)}>
            Move
          </button>
        </div>
      </form>
    </div>
  );
}

type Dialog =
  | { kind: "rename-dashboard"; dashboard: BrowserDashboard }
  | { kind: "move"; dashboard: BrowserDashboard }
  | { kind: "rename-space"; space: { id: string; name: string } };

export function DashboardBrowser({
  dashboards,
  spaces,
  current,
  view: initialView,
  preview: initialPreview,
  thumbs,
  canEdit,
}: {
  /** The dashboards of this level: of the space, or those in no space. */
  dashboards: BrowserDashboard[];
  /** All spaces, with the number of their dashboards. */
  spaces: BrowserSpace[];
  /** The space that is open; null = the overview. */
  current: { id: string; name: string } | null;
  view: View;
  /** Whether the tiles show the preview of the dashboard. */
  preview: boolean;
  /** The previews of the dashboards, rendered by the server (only for the tiles). */
  thumbs?: Record<string, React.ReactNode>;
  canEdit: boolean;
}) {
  const router = useRouter();
  const [view, setView] = useState<View>(initialView);
  const [preview, setPreview] = useState(initialPreview);
  const [text, setText] = useState("");
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // another tab may have changed the view: the server's answer wins
  useEffect(() => setView(initialView), [initialView]);
  useEffect(() => setPreview(initialPreview), [initialPreview]);

  function remember(cookie: string, value: string) {
    try {
      document.cookie = `${cookie}=${value}; path=/; max-age=31536000; samesite=lax`;
    } catch {
      // blocked cookies: the choice just isn't remembered
    }
    // let the server send what is shown now (previews only when they are visible)
    router.refresh();
  }

  function chooseView(next: View) {
    setView(next);
    remember(VIEW_COOKIE, next);
  }

  function choosePreview(next: boolean) {
    setPreview(next);
    remember(PREVIEW_COOKIE, next ? "on" : "off");
  }

  async function call(url: string, method: "PUT" | "DELETE", body?: unknown): Promise<string | null> {
    setError(null);
    try {
      const res = await fetch(url, { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
      if (!res.ok) return ((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? "Die Aktion ist fehlgeschlagen.";
      router.refresh();
      return null;
    } catch {
      return "Netzwerkfehler.";
    }
  }

  async function act(url: string, method: "PUT" | "DELETE", body?: unknown) {
    const err = await call(url, method, body);
    if (err) setError(err);
  }

  function dashboardMenu(d: BrowserDashboard): ActionMenuItem[] {
    if (!canEdit) return [];
    return [
      { label: "Rename", onSelect: () => setDialog({ kind: "rename-dashboard", dashboard: d }) },
      ...(spaces.length > 0 ? [{ label: "Move to space …", onSelect: () => setDialog({ kind: "move", dashboard: d }) }] : []),
      {
        label: "Delete",
        danger: true,
        onSelect: () => window.confirm(`Dashboard „${d.title}“ endgültig löschen? Die Reports bleiben erhalten.`) && void act(`/api/dashboards/${d.slug}`, "DELETE"),
      },
    ];
  }

  function spaceMenu(s: { id: string; name: string }): ActionMenuItem[] {
    if (!canEdit) return [];
    return [
      { label: "Rename", onSelect: () => setDialog({ kind: "rename-space", space: s }) },
      {
        label: "Delete",
        danger: true,
        onSelect: () => {
          if (!window.confirm(`Space „${s.name}“ löschen? Die Dashboards darin bleiben erhalten und liegen danach direkt unter „Dashboards“.`)) return;
          void call(`/api/dashboard-spaces/${s.id}`, "DELETE").then((err) => {
            if (err) setError(err);
            else if (current?.id === s.id) router.push("/dashboards");
          });
        },
      },
    ];
  }

  // Dragging a dashboard onto a space moves it in; onto "Dashboards" in the path, out
  const drag = (d: BrowserDashboard) =>
    canEdit
      ? {
          draggable: true,
          onDragStart: (e: React.DragEvent) => {
            e.dataTransfer.effectAllowed = "move";
            e.dataTransfer.setData("text/plain", d.title);
            setDragging(d.slug);
          },
          onDragEnd: () => {
            setDragging(null);
            setOver(null);
          },
        }
      : {};
  const drop = (space: string | null) => {
    const key = space ?? TOP;
    const accepts = dragging !== null;
    return {
      "data-over": over === key && accepts ? true : undefined,
      onDragOver: (e: React.DragEvent) => {
        if (!accepts) return;
        e.preventDefault();
        setOver(key);
      },
      onDragLeave: () => setOver((o) => (o === key ? null : o)),
      onDrop: (e: React.DragEvent) => {
        if (!dragging) return;
        e.preventDefault();
        void act(`/api/dashboards/${dragging}`, "PUT", { space });
        setDragging(null);
        setOver(null);
      },
    };
  };

  const reportsOf = (d: BrowserDashboard) => countLabel(d.placed.length, "Report", "Reports");
  const spaceHref = (id: string) => `/dashboards?space=${id}`;

  const spaceEntry = (s: BrowserSpace) => (
    <div key={s.id} className={`rp-folder ${view === "list" ? "rp-row" : "rp-tile"}`} role={view === "list" ? "row" : undefined} {...drop(s.id)}>
      <span className="rp-name" role={view === "list" ? "cell" : undefined}>
        <ActionMenu items={spaceMenu(s)} label={`Aktionen für Space ${s.name}`} icon={<FolderIcon />} />
        <Link className="rp-folder-name" href={spaceHref(s.id)} title="Space öffnen" draggable={false}>
          {s.name}
        </Link>
        <span className="dbb-count">{countLabel(s.count, "Dashboard", "Dashboards")}</span>
      </span>
    </div>
  );

  const row = (d: BrowserDashboard) => (
    <div key={d.slug} className="rp-row" role="row" {...drag(d)}>
      <span className="rp-name" role="cell">
        <span className="rp-symbol">
          <DashboardIcon />
        </span>
        <Link href={`/dashboards/${d.slug}`} title={d.description || undefined} draggable={false}>
          {d.title}
        </Link>
      </span>
      <span role="cell">{d.placed.length}</span>
      <span role="cell">{WHEN.format(new Date(d.createdAt))}</span>
      <span role="cell">{d.ownerName}</span>
      <span role="cell">{WHEN.format(new Date(d.updatedAt))}</span>
      <span role="cell" className="rp-actions">
        <ActionMenu items={dashboardMenu(d)} label={`Aktionen für ${d.title}`} />
      </span>
    </div>
  );

  const card = (d: BrowserDashboard) => (
    <div key={d.slug} className="db-card" {...drag(d)}>
      <Link href={`/dashboards/${d.slug}`} className="db-card-link" draggable={false}>
        {d.placed.length === 0 ? (
          <div className="db-thumb empty" aria-hidden="true">
            <span>Noch leer</span>
          </div>
        ) : (
          (thumbs?.[d.slug] ?? <DashboardThumb placed={d.placed} />)
        )}
        <div className="db-card-body">
          <h3>{d.title}</h3>
          {d.description && <p className="db-card-desc">{d.description}</p>}
          <p className="db-card-meta">
            <span>{reportsOf(d)}</span>
            <span title={`von ${d.ownerName}`}>Geändert am {DAY.format(new Date(d.updatedAt))}</span>
          </p>
        </div>
      </Link>
      {canEdit && (
        <span className="db-card-menu">
          <ActionMenu items={dashboardMenu(d)} label={`Aktionen für ${d.title}`} />
        </span>
      )}
    </div>
  );

  // without the preview: the name only, like a report tile
  const tile = (d: BrowserDashboard) => (
    <div key={d.slug} className="rp-tile" {...drag(d)}>
      <ActionMenu items={dashboardMenu(d)} label={`Aktionen für ${d.title}`} icon={<DashboardIcon />} />
      <span className="rp-name">
        <Link href={`/dashboards/${d.slug}`} title={d.description || undefined} draggable={false}>
          {d.title}
        </Link>
      </span>
    </div>
  );

  const tableHead = (
    <div className="rp-row rp-head" role="row">
      <span role="columnheader">Name</span>
      <span role="columnheader">Reports</span>
      <span role="columnheader">Created</span>
      <span role="columnheader">Owner</span>
      <span role="columnheader">Updated</span>
      <span role="columnheader">Actions</span>
    </div>
  );

  const nothing = (current ? 0 : spaces.length) === 0 && dashboards.length === 0;
  const shownSpaces = current ? [] : spaces.filter((s) => matches(text, s.name, ...(s.titles ?? [])));
  const list = dashboards.filter((d) => matches(text, d.title, d.description, d.ownerName));
  const noMatch = !nothing && shownSpaces.length === 0 && list.length === 0;

  const dialogNode =
    dialog?.kind === "rename-dashboard" ? (
      <NameDialog
        title="Rename dashboard"
        label="Enter a new dashboard name"
        initial={dialog.dashboard.title}
        maxLength={160}
        onClose={() => setDialog(null)}
        onSave={(title) => (title === dialog.dashboard.title ? Promise.resolve(null) : call(`/api/dashboards/${dialog.dashboard.slug}`, "PUT", { title }))}
      />
    ) : dialog?.kind === "rename-space" ? (
      <NameDialog
        title="Rename space"
        label="Enter a new space name"
        initial={dialog.space.name}
        onClose={() => setDialog(null)}
        onSave={(name) => (name === dialog.space.name ? Promise.resolve(null) : call(`/api/dashboard-spaces/${dialog.space.id}`, "PUT", { name }))}
      />
    ) : dialog?.kind === "move" ? (
      <MoveDialog
        title={dialog.dashboard.title}
        spaces={spaces}
        current={current?.id ?? null}
        onClose={() => setDialog(null)}
        onSave={(space) => call(`/api/dashboards/${dialog.dashboard.slug}`, "PUT", { space })}
      />
    ) : null;

  const errorNode = error && (
    <p className="rb-state err" role="alert">
      {error}
    </p>
  );

  // nothing at all yet: the invitation instead of an empty page
  if (!current && nothing) {
    return (
      <div className="card db-empty">
        <h3>Noch keine Dashboards</h3>
        <p className="empty">
          Ein Dashboard stellt veröffentlichte Reports nebeneinander.{" "}
          {canEdit ? "Lege eines an und füge Reports hinzu." : "Sobald jemand eines anlegt, erscheint es hier."}
        </p>
        {canEdit && <NewDashboardButton />}
      </div>
    );
  }

  return (
    <div className="rp dbb">
      {current && (
        <nav className="rp-crumbs" aria-label="Pfad">
          {/* dropping a dashboard here takes it out of the space */}
          <Link className="rp-crumb" href="/dashboards" draggable={false} title={canEdit ? "Zur Übersicht. Ein Dashboard hierher ziehen nimmt es aus dem Space." : "Zur Übersicht"} {...drop(null)}>
            Dashboards
          </Link>
          <span aria-hidden="true">/</span>
          <b className="rp-name">
            <ActionMenu items={spaceMenu(current)} label={`Aktionen für Space ${current.name}`} icon={<FolderIcon />} />
            {current.name}
          </b>
        </nav>
      )}
      <div className="rp-top">
        <input className="rb-search rl-search" type="search" value={text} placeholder="Dashboards durchsuchen …" aria-label="Dashboards durchsuchen" onChange={(e) => setText(e.target.value)} />
        <span className="db-spacer" />
        {view === "grid" && <PreviewToggle preview={preview} onChange={choosePreview} />}
        <ViewSwitch view={view} onChange={chooseView} />
      </div>
      {errorNode}

      {current && nothing ? (
        <p className="empty rp-none">
          Dieser Space ist leer. {canEdit ? "Lege hier ein Dashboard an, oder ziehe in der Übersicht ein Dashboard auf den Space." : "Sobald jemand ein Dashboard hineinlegt, erscheint es hier."}
        </p>
      ) : noMatch ? (
        <p className="empty rp-none">Kein Dashboard passt zur Suche.</p>
      ) : view === "list" ? (
        <div className="rp-table dbb-table" role="table" aria-label={current ? `Dashboards im Space ${current.name}` : "Spaces und Dashboards"}>
          {tableHead}
          {shownSpaces.map(spaceEntry)}
          {list.map(row)}
        </div>
      ) : preview ? (
        <>
          {shownSpaces.length > 0 && <div className="rp-tiles">{shownSpaces.map(spaceEntry)}</div>}
          {list.length > 0 && <div className="db-list">{list.map(card)}</div>}
        </>
      ) : (
        <div className="rp-tiles">
          {shownSpaces.map(spaceEntry)}
          {list.map(tile)}
        </div>
      )}

      {dialogNode}
    </div>
  );
}
