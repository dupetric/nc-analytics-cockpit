"use client";

import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { NewReportButton } from "@/components/report/NewReportButton";
import type { ReportCard as Report } from "@/lib/report/reader";
import { ROLE_LABEL, ROLES, type Role } from "@/lib/roles";

/**
 * The Reports page, laid out like the "Analyze" tab of eazyBI: pick a cube at the
 * top ("All Cubes" by default), below it the reports grouped by cube, inside a
 * cube optionally in folders.
 *
 * - List: one row per report with Created, Owner, Updated, Updated by and an
 *   Actions menu (⋯).
 * - Tiles: only the names; the symbol in front of a name turns into ⋯ on hover
 *   and opens the same menu.
 * - Folders work the same way in both views (symbol → ⋯: Edit, Delete). Clicking
 *   a folder steps into it: only its reports are shown, with a path back. A report
 *   is put into a folder by dragging it onto the folder; dragging it onto the cube
 *   (heading, or the cube in the path) takes it out again.
 */

export type BrowserCube = { id: string; label: string };
export type BrowserFolder = { id: string; cube: string; name: string; roles: Role[] };

type View = "list" | "grid";
type MenuItem = { label: string; onSelect: () => void; danger?: boolean };

const VIEW_KEY = "cockpit-reports-view";
const OTHER = "";
const MENU_WIDTH = 190;
const WHEN = new Intl.DateTimeFormat("de-DE", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Europe/Berlin" });

function when(iso?: string): string {
  return iso ? WHEN.format(new Date(iso)) : "–";
}

function FolderIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className="rb-icon">
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
    </svg>
  );
}

function CubeIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className="rb-icon">
      <path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16zM3.27 6.96 12 12.01l8.73-5.05M12 22.08V12" />
    </svg>
  );
}

/** The one symbol for all reports: a document with a small bar chart. */
function ReportIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className="rb-icon">
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6M8 17v-3M12 17v-7M16 17v-5" />
    </svg>
  );
}

/** A ⋯ menu. With `icon`, the icon is shown and turns into ⋯ on hover or focus. */
function Menu({ items, label, icon }: { items: MenuItem[]; label: string; icon?: React.ReactNode }) {
  // where the open menu sits, in viewport coordinates; null = closed
  const [at, setAt] = useState<React.CSSProperties | null>(null);
  const open = at !== null;
  const ref = useRef<HTMLSpanElement>(null);

  function toggle() {
    if (open) return setAt(null);
    const r = ref.current!.getBoundingClientRect();
    const height = items.length * 34 + 10;
    // below the button, or above it when there is no room; aligned so it stays on screen
    const top = r.bottom + height + 8 > window.innerHeight ? Math.max(8, r.top - height - 4) : r.bottom + 4;
    setAt(r.left + MENU_WIDTH + 8 > window.innerWidth ? { top, right: Math.max(8, window.innerWidth - r.right) } : { top, left: r.left });
  }

  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent ? e.key === "Escape" : e.type !== "mousedown" || !ref.current?.contains(e.target as Node)) setAt(null);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", close);
    // the menu is fixed to the viewport: it must not stay behind when the page moves
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", close);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [open]);

  if (items.length === 0) return icon ? <span className="rp-symbol">{icon}</span> : null;
  return (
    <span className={`rp-menu${icon ? " swap" : ""}${open ? " open" : ""}`} ref={ref}>
      <button type="button" className="rp-menu-btn" aria-haspopup="menu" aria-expanded={open} aria-label={label} title={label} onClick={toggle}>
        {icon && <span className="rp-menu-icon">{icon}</span>}
        <span className="rp-menu-dots" aria-hidden="true">
          ⋯
        </span>
      </button>
      {open && (
        <span className="rp-menu-list" role="menu" style={at}>
          {items.map((item) => (
            <button
              key={item.label}
              type="button"
              role="menuitem"
              className={item.danger ? "danger" : undefined}
              onClick={() => {
                setAt(null);
                item.onSelect();
              }}
            >
              {item.label}
            </button>
          ))}
        </span>
      )}
    </span>
  );
}

/** "Edit" of a folder (new name, data access roles) and "New folder" (name only). */
function FolderDialog({
  folder,
  onClose,
  onSave,
}: {
  folder: { name: string; roles: Role[] } | null;
  onClose: () => void;
  onSave: (value: { name: string; roles: Role[] }) => Promise<string | null>;
}) {
  const [name, setName] = useState(folder?.name ?? "");
  const [roles, setRoles] = useState<Role[]>(folder?.roles ?? []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const free = ROLES.filter((r) => !roles.includes(r));

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    const err = await onSave({ name: name.trim(), roles });
    setBusy(false);
    if (err) setError(err);
    else onClose();
  }

  return (
    <div className="rp-overlay" role="presentation" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <form className="rp-dialog" role="dialog" aria-modal="true" aria-label={folder ? "Edit folder" : "New folder"} onSubmit={submit}>
        <h3>{folder ? "Edit folder" : "New folder"}</h3>
        <label>
          {folder ? "Enter a new folder name" : "Folder name"}
          <input className="dm-input" value={name} maxLength={80} autoFocus onChange={(e) => setName(e.target.value)} />
        </label>
        {folder && (
          <div className="rp-roles">
            <span className="rp-roles-label">Data access roles</span>
            <p className="dm-muted">Nur Personen mit einer dieser Rollen sehen den Ordner und seine Reports. Ohne Rolle sehen ihn alle. Admins sehen ihn immer.</p>
            <div className="rp-role-chips">
              {roles.map((r) => (
                <span key={r} className="rp-role">
                  {ROLE_LABEL[r]}
                  <button type="button" aria-label={`${ROLE_LABEL[r]} entfernen`} onClick={() => setRoles(roles.filter((x) => x !== r))}>
                    ×
                  </button>
                </span>
              ))}
              {roles.length === 0 && <span className="dm-muted">Keine Rolle: für alle sichtbar</span>}
            </div>
            {free.length > 0 && (
              <select
                className="dm-input"
                value=""
                aria-label="Rolle hinzufügen"
                onChange={(e) => {
                  if (e.target.value) setRoles([...roles, e.target.value as Role]);
                }}
              >
                <option value="">Add role …</option>
                {free.map((r) => (
                  <option key={r} value={r}>
                    {ROLE_LABEL[r]}
                  </option>
                ))}
              </select>
            )}
          </div>
        )}
        {error && (
          <p className="rb-state err" role="alert">
            {error}
          </p>
        )}
        <div className="rp-dialog-actions">
          <button type="button" className="btn small quiet" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn small primary" disabled={busy || !name.trim()}>
            Save
          </button>
        </div>
      </form>
    </div>
  );
}

/**
 * "Import | Export" under a cube name: one split button, the two halves
 * separated by a vertical line. The left half opens a file picker (every
 * definition becomes a new draft report and keeps the cube from its own MDX);
 * the right half downloads the reports of the cube as JSON.
 */
function CubeTransfer({ cube, count }: { cube: string | null; count: number }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  async function onFiles(e: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    e.target.value = "";
    if (files.length === 0) return;
    setBusy(true);
    setErr(null);
    try {
      // one report per file, or all reports of an exported bundle
      const reports: unknown[] = [];
      for (const file of files) {
        const data: unknown = JSON.parse(await file.text());
        if (Array.isArray(data)) reports.push(...data);
        else if (data && typeof data === "object" && Array.isArray((data as { reports?: unknown[] }).reports))
          reports.push(...(data as { reports: unknown[] }).reports);
        else reports.push(data);
      }
      const res = await fetch("/api/reports/import", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reports }),
      });
      const out = (await res.json().catch(() => null)) as { error?: string } | null;
      if (!res.ok) {
        setErr(out?.error ?? "Der Import ist fehlgeschlagen.");
        return;
      }
      router.refresh();
    } catch {
      setErr("Datei konnte nicht gelesen werden – ein JSON-Report wird erwartet.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <span className="btn-split">
        <button
          type="button"
          className={busy ? "btn small busy" : "btn small"}
          disabled={busy}
          onClick={() => inputRef.current?.click()}
        >
          {busy ? "Importiere …" : "Import"}
        </button>
        <span className="btn-sep" aria-hidden="true" />
        <a
          className="btn small"
          href={`/api/reports/export-all?cube=${encodeURIComponent(cube ?? "other")}`}
          title={cube ? "Alle Reports dieses Cubes als JSON laden" : "Alle Reports ohne Cube als JSON laden"}
        >
          Export <span className="btn-count">{count}</span>
        </a>
        <input ref={inputRef} type="file" accept=".json,application/json" multiple hidden disabled={busy} onChange={(e) => void onFiles(e)} />
      </span>
      {err && (
        <span className="report-create-err" role="alert">
          {err}
        </span>
      )}
    </>
  );
}

export function ReportBrowser({
  reports,
  cubes,
  folders,
  canEdit,
  defaultTeam,
}: {
  reports: Report[];
  cubes: BrowserCube[];
  folders: BrowserFolder[];
  canEdit: boolean;
  /** The team a new report is created in (undefined = the user may not create). */
  defaultTeam?: string;
}) {
  const router = useRouter();
  const [view, setView] = useState<View>("list");
  const [cube, setCube] = useState("all");
  const [text, setText] = useState("");
  // the folder the user stepped into; null = the overview of all cubes
  const [inside, setInside] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ slug: string; title: string } | null>(null);
  const [dialog, setDialog] = useState<{ cube: string; folder: BrowserFolder | null } | null>(null);
  const [dragging, setDragging] = useState<{ slug: string; cube: string } | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // The stored view is only known in the browser
  useEffect(() => {
    try {
      if (localStorage.getItem(VIEW_KEY) === "grid") setView("grid");
    } catch {
      // blocked storage: the view just isn't remembered
    }
  }, []);

  function chooseView(next: View) {
    setView(next);
    try {
      localStorage.setItem(VIEW_KEY, next);
    } catch {
      // see above
    }
  }

  async function call(url: string, method: "PUT" | "POST" | "DELETE", body?: unknown): Promise<string | null> {
    setError(null);
    try {
      const res = await fetch(url, { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as { error?: string } | null;
        return data?.error ?? "Die Aktion ist fehlgeschlagen.";
      }
      router.refresh();
      return null;
    } catch {
      return "Netzwerkfehler.";
    }
  }

  async function act(url: string, method: "PUT" | "POST" | "DELETE", body?: unknown) {
    const err = await call(url, method, body);
    if (err) setError(err);
  }

  const needle = text.trim().toLowerCase();
  const shown = useMemo(
    () => reports.filter((r) => !needle || `${r.title} ${r.ownerName ?? ""}`.toLowerCase().includes(needle)).sort((a, b) => a.title.localeCompare(b.title, "de")),
    [reports, needle],
  );

  const sections = [
    ...cubes.filter((c) => cube === "all" || c.id === cube),
    // reports written as text use several cubes or none
    ...(cube === "all" && shown.some((r) => !r.cubeId || !cubes.some((c) => c.id === r.cubeId)) ? [{ id: OTHER, label: "Other reports" }] : []),
  ];
  const inSection = (id: string) => shown.filter((r) => (id === OTHER ? !r.cubeId || !cubes.some((c) => c.id === r.cubeId) : r.cubeId === id));
  // what the per-cube "Export" downloads: everything the user may see, search not applied
  const countIn = (id: string) => reports.filter((r) => (id === OTHER ? !r.cubeId || !cubes.some((c) => c.id === r.cubeId) : r.cubeId === id)).length;

  function reportMenu(r: Report): MenuItem[] {
    const items: MenuItem[] = [];
    if (r.source === "editor" && r.editable) {
      items.push({ label: "Rename", onSelect: () => setRenaming({ slug: r.slug, title: r.title }) });
      items.push({ label: r.private ? "Make Public" : "Make Private", onSelect: () => void act(`/api/reports/${r.slug}`, "PUT", { private: !r.private }) });
    }
    items.push({ label: "Export Definition", onSelect: () => (window.location.href = `/api/reports/${r.slug}/export`) });
    if (r.source === "editor" && r.editable) {
      items.push({
        label: "Delete",
        danger: true,
        onSelect: () => window.confirm(`Report „${r.title}“ endgültig löschen?`) && void act(`/api/reports/${r.slug}`, "DELETE"),
      });
    }
    return items;
  }

  function folderMenu(f: BrowserFolder): MenuItem[] {
    if (!canEdit) return [];
    return [
      { label: "Edit", onSelect: () => setDialog({ cube: f.cube, folder: f }) },
      {
        label: "Delete",
        danger: true,
        onSelect: () => window.confirm(`Ordner „${f.name}“ löschen? Die Reports darin bleiben erhalten und liegen danach direkt im Cube.`) && void act(`/api/report-folders/${f.id}`, "DELETE"),
      },
    ];
  }

  function name(r: Report) {
    if (renaming?.slug === r.slug) {
      const save = () => {
        const title = renaming.title.trim();
        setRenaming(null);
        if (title && title !== r.title) void act(`/api/reports/${r.slug}`, "PUT", { title });
      };
      return (
        <input
          className="dm-input rp-rename"
          value={renaming.title}
          maxLength={160}
          autoFocus
          aria-label="Neuer Name"
          onChange={(e) => setRenaming({ slug: r.slug, title: e.target.value })}
          onBlur={save}
          onKeyDown={(e) => {
            if (e.key === "Enter") save();
            if (e.key === "Escape") setRenaming(null);
          }}
        />
      );
    }
    return (
      <>
        <a href={r.status === "draft" ? `/reports/editor/${r.slug}` : `/reports/${r.slug}`}>{r.title}</a>
        {r.status === "draft" && <span className="pill-tag warn">Entwurf</span>}
        {r.private && <span className="pill-tag">Private</span>}
      </>
    );
  }

  // Dragging a report onto a folder of the same cube (or the cube heading) moves it
  const drag = (r: Report) =>
    r.editable && r.source === "editor" && r.cubeId
      ? {
          draggable: true,
          onDragStart: (e: React.DragEvent) => {
            e.dataTransfer.effectAllowed = "move";
            e.dataTransfer.setData("text/plain", r.slug);
            setDragging({ slug: r.slug, cube: r.cubeId! });
          },
          onDragEnd: () => {
            setDragging(null);
            setOver(null);
          },
        }
      : {};
  const drop = (cubeId: string, folder: string | null) => {
    const key = `${cubeId}:${folder ?? ""}`;
    const accepts = dragging?.cube === cubeId;
    return {
      "data-over": over === key && accepts ? true : undefined,
      onDragOver: (e: React.DragEvent) => {
        if (!accepts) return;
        e.preventDefault();
        setOver(key);
      },
      onDragLeave: () => setOver((o) => (o === key ? null : o)),
      onDrop: (e: React.DragEvent) => {
        if (!accepts || !dragging) return;
        e.preventDefault();
        void act(`/api/reports/${dragging.slug}`, "PUT", { folder });
        setDragging(null);
        setOver(null);
      },
    };
  };

  const row = (r: Report) => (
    <div key={r.slug} className="rp-row" role="row" {...drag(r)}>
      <span className="rp-name" role="cell">
        <span className="rp-symbol">
          <ReportIcon />
        </span>
        {name(r)}
      </span>
      <span role="cell">{when(r.createdAt)}</span>
      <span role="cell">{r.ownerName ?? "–"}</span>
      <span role="cell">{when(r.updatedAt)}</span>
      <span role="cell">{r.updatedByName ?? "–"}</span>
      <span role="cell" className="rp-actions">
        <Menu items={reportMenu(r)} label={`Aktionen für ${r.title}`} />
      </span>
    </div>
  );

  const tile = (r: Report) => (
    <div key={r.slug} className="rp-tile" {...drag(r)}>
      <Menu items={reportMenu(r)} label={`Aktionen für ${r.title}`} icon={<ReportIcon />} />
      <span className="rp-name">{name(r)}</span>
    </div>
  );

  const viewSwitch = (
    <div className="rl-tabs rl-view" role="radiogroup" aria-label="Ansicht">
      <button type="button" role="radio" aria-checked={view === "list"} title="Liste" aria-label="Liste" onClick={() => chooseView("list")}>
        <svg viewBox="0 0 24 24" className="rb-icon" aria-hidden="true">
          <path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01" />
        </svg>
      </button>
      <button type="button" role="radio" aria-checked={view === "grid"} title="Kacheln" aria-label="Kacheln" onClick={() => chooseView("grid")}>
        <svg viewBox="0 0 24 24" className="rb-icon" aria-hidden="true">
          <path d="M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z" />
        </svg>
      </button>
    </div>
  );

  const tableHead = (
    <div className="rp-row rp-head" role="row">
      <span role="columnheader">Name</span>
      <span role="columnheader">Created</span>
      <span role="columnheader">Owner</span>
      <span role="columnheader">Updated</span>
      <span role="columnheader">Updated by</span>
      <span role="columnheader">Actions</span>
    </div>
  );

  const dialogNode = dialog && (
    <FolderDialog
      folder={dialog.folder}
      onClose={() => setDialog(null)}
      onSave={(value) =>
        dialog.folder ? call(`/api/report-folders/${dialog.folder.id}`, "PUT", value) : call("/api/report-folders", "POST", { cube: dialog.cube, name: value.name })
      }
    />
  );

  const folderHead = (f: BrowserFolder) => (
    <div key={f.id} className={`rp-folder ${view === "list" ? "rp-row" : "rp-tile"}`} role={view === "list" ? "row" : undefined} {...drop(f.cube, f.id)}>
      <span className="rp-name">
        <Menu items={folderMenu(f)} label={`Aktionen für Ordner ${f.name}`} icon={<FolderIcon />} />
        <button type="button" className="rp-folder-name" title="Ordner öffnen" onClick={() => setInside(f.id)}>
          {f.name}
        </button>
      </span>
    </div>
  );

  const current = inside ? folders.find((f) => f.id === inside) : undefined;
  if (current) {
    const cubeLabel = cubes.find((c) => c.id === current.cube)?.label ?? current.cube;
    const content = shown.filter((r) => r.folder === current.id);
    return (
      <div className="rp">
        <nav className="rp-crumbs" aria-label="Pfad">
          <button type="button" className="rp-crumb" onClick={() => setInside(null)}>
            Reports
          </button>
          <span aria-hidden="true">/</span>
          {/* dropping a report here takes it out of the folder */}
          <button type="button" className="rp-crumb" onClick={() => setInside(null)} {...drop(current.cube, null)}>
            {cubeLabel}
          </button>
          <span aria-hidden="true">/</span>
          <b className="rp-name">
            <Menu items={folderMenu(current)} label={`Aktionen für Ordner ${current.name}`} icon={<FolderIcon />} />
            {current.name}
          </b>
          <span className="db-spacer" />
          {viewSwitch}
        </nav>
        {error && (
          <p className="rb-state err" role="alert">
            {error}
          </p>
        )}
        {content.length === 0 ? (
          <p className="empty rp-none">Dieser Ordner ist leer. Ziehe in der Übersicht des Cubes einen Report auf den Ordner, um ihn hineinzulegen.</p>
        ) : view === "list" ? (
          <div className="rp-table" role="table" aria-label={`Reports im Ordner ${current.name}`}>
            {tableHead}
            {content.map((r) => row(r))}
          </div>
        ) : (
          <div className="rp-tiles">{content.map(tile)}</div>
        )}
        {dialogNode}
      </div>
    );
  }

  return (
    <div className="rp">
      <div className="rp-top">
        <label className="rp-select">
          Select cube:
          <select className="select" value={cube} onChange={(e) => setCube(e.target.value)}>
            <option value="all">All Cubes</option>
            {cubes.map((c) => (
              <option key={c.id} value={c.id}>
                {c.label}
              </option>
            ))}
          </select>
        </label>
        <input className="rb-search rl-search" type="search" value={text} placeholder="Reports durchsuchen …" aria-label="Reports durchsuchen" onChange={(e) => setText(e.target.value)} />
        {viewSwitch}
      </div>
      {error && (
        <p className="rb-state err" role="alert">
          {error}
        </p>
      )}

      {sections.map((section) => {
        const all = inSection(section.id);
        const own = folders.filter((f) => f.cube === section.id).sort((a, b) => a.name.localeCompare(b.name, "de"));
        const root = all.filter((r) => !r.folder || !own.some((f) => f.id === r.folder));
        const empty = all.length === 0 && own.length === 0;
        return (
          <section key={section.id || "other"} className="rp-cube">
            <header className="section-head" {...(section.id ? drop(section.id, null) : {})}>
              <h2>
                {section.id && <CubeIcon />}
                {section.label}
                <span className="count" title={all.length === 1 ? "1 Report" : `${all.length} Reports`}>
                  {all.length}
                </span>
              </h2>
              <div className="section-actions">
                {canEdit && section.id && defaultTeam && <NewReportButton defaultTeam={defaultTeam} cube={section.id} small />}
                {canEdit && section.id && (
                  <button type="button" className="btn small" onClick={() => setDialog({ cube: section.id, folder: null })}>
                    New folder
                  </button>
                )}
                {canEdit && defaultTeam && <CubeTransfer cube={section.id || null} count={countIn(section.id)} />}
              </div>
            </header>
            {empty ? (
              <p className="empty rp-none">{needle ? "Kein Report passt zur Suche." : "Noch keine Reports in diesem Cube."}</p>
            ) : view === "list" ? (
              <div className="rp-table" role="table" aria-label={`Reports im Cube ${section.label}`}>
                {tableHead}
                {own.map((f) => folderHead(f))}
                {root.map((r) => row(r))}
              </div>
            ) : (
              <div className="rp-tiles">
                {own.map((f) => folderHead(f))}
                {root.map(tile)}
              </div>
            )}
          </section>
        );
      })}

      {dialogNode}
    </div>
  );
}
