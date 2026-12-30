"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { ActionMenu, type ActionMenuItem } from "@/components/ActionMenu";
import { DashboardThumb } from "@/components/dashboard/DashboardThumb";
import { NameDialog } from "@/components/NameDialog";
import { Dialog as FormDialog } from "@/components/Dialog";
import { useFormatter, useTranslations } from "next-intl";
import { ViewSwitch, type View } from "@/components/ViewSwitch";
import { countLabel, matches, PREVIEW_COOKIE, VIEW_COOKIE } from "@/lib/dashboard/browse";
import type { PlacedTile } from "@/lib/dashboard/store";
import { ROLES, type Role } from "@/lib/roles";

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
export type BrowserSpace = { id: string; name: string; roles?: Role[]; count: number; titles?: string[] };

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
 * "Vorschau" on/off: a plain switch with its label. It is drawn like the
 * light/dark switch in the top bar (same track, same sliding highlight).
 */
function PreviewToggle({ preview, onChange }: { preview: boolean; onChange: (next: boolean) => void }) {
  const t = useTranslations("workspace");
  return (
    <label className="dbb-toggle">
      <input type="checkbox" role="switch" checked={preview} onChange={(e) => onChange(e.target.checked)} />
      <span className="dbb-toggle-track" aria-hidden="true" />
      {t("preview")}
    </label>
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
  const t = useTranslations("workspace");
  const common = useTranslations("common");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    if (busy) return;
    setBusy(true);
    const err = await onSave(target === TOP ? null : target);
    setBusy(false);
    if (err) setError(err);
    else onClose();
  }

  return (
    <FormDialog title={t("moveDashboard")} onClose={() => !busy && onClose()} onSubmit={submit}>
        <label className="eb-field">
          {t("moveTo", { name: title })}
          <select className="dm-input" value={target} data-autofocus onChange={(e) => setTarget(e.target.value)}>
            <option value={TOP}>{t("noSpace")}</option>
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
          <button type="button" className="btn small quiet" disabled={busy} onClick={onClose}>
            {common("cancel")}
          </button>
          <button type="submit" className="btn small primary" disabled={busy || target === (current ?? TOP)}>
            {t("move")}
          </button>
        </div>
    </FormDialog>
  );
}

/** Edit a dashboard space: name + optional RBAC data-access roles (mirrors ReportFolder dialog). */
function SpaceEditDialog({
  space,
  onClose,
  onSave,
}: {
  space: { id: string; name: string; roles?: Role[] };
  onClose: () => void;
  onSave: (value: { name: string; roles: Role[] }) => Promise<string | null>;
}) {
  const [name, setName] = useState(space.name);
  const [roles, setRoles] = useState<Role[]>(space.roles ?? []);
  const t = useTranslations("workspace");
  const common = useTranslations("common");
  const roleLabel = useTranslations("settings.profile.roles");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const free = ROLES.filter((r) => !roles.includes(r));

  async function submit() {
    if (busy || !name.trim()) return;
    setBusy(true);
    const err = await onSave({ name: name.trim(), roles });
    setBusy(false);
    if (err) setError(err);
    else onClose();
  }

  return (
    <FormDialog title={t("editSpace")} onClose={() => !busy && onClose()} onSubmit={submit}>
      <label className="eb-field">
        {t("spaceName")}
        <input className="dm-input" value={name} maxLength={80} data-autofocus onChange={(e) => setName(e.target.value)} />
      </label>
      <div className="rp-roles">
        <span className="rp-roles-label">{t("roles")}</span>
        <p className="dm-muted">{t("spaceRolesHint")}</p>
        <div className="rp-role-chips">
          {roles.map((r) => (
            <span key={r} className="rp-role">
              {roleLabel(r)}
              <button type="button" aria-label={t("removeRole", { role: roleLabel(r) })} onClick={() => setRoles(roles.filter((x) => x !== r))}>
                ×
              </button>
            </span>
          ))}
          {roles.length === 0 && <span className="dm-muted">{t("anyRole")}</span>}
        </div>
        {free.length > 0 && (
          <select
            className="dm-input"
            value=""
            aria-label={t("addRole")}
            onChange={(e) => {
              if (e.target.value) setRoles([...roles, e.target.value as Role]);
            }}
          >
            <option value="">{t("addRole")} …</option>
            {free.map((r) => (
              <option key={r} value={r}>
                {roleLabel(r)}
              </option>
            ))}
          </select>
        )}
      </div>
      {error && (
        <p className="rb-state err" role="alert">
          {error}
        </p>
      )}
      <div className="rp-dialog-actions">
        <button type="button" className="btn small quiet" disabled={busy} onClick={onClose}>
          {common("cancel")}
        </button>
        <button type="submit" className="btn small primary" disabled={busy || !name.trim()}>
          {common("save")}
        </button>
      </div>
    </FormDialog>
  );
}

type Dialog =
  | { kind: "rename-dashboard"; dashboard: BrowserDashboard }
  | { kind: "move"; dashboard: BrowserDashboard }
  | { kind: "edit-space"; space: { id: string; name: string; roles?: Role[] } };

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
  current: { id: string; name: string; roles?: Role[] } | null;
  view: View;
  /** Whether the tiles show the preview of the dashboard. */
  preview: boolean;
  /** The previews of the dashboards, rendered by the server (only for the tiles). */
  thumbs?: Record<string, React.ReactNode>;
  canEdit: boolean;
}) {
  const router = useRouter();
  const t = useTranslations("workspace");
  const common = useTranslations("common");
  const f = useFormatter();
  const stamp = (value: string) => f.dateTime(new Date(value), { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/Berlin" });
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
      if (!res.ok) return ((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? t("failed");
      router.refresh();
      return null;
    } catch {
      return t("networkError");
    }
  }

  async function act(url: string, method: "PUT" | "DELETE", body?: unknown) {
    const err = await call(url, method, body);
    if (err) setError(err);
  }

  function dashboardMenu(d: BrowserDashboard): ActionMenuItem[] {
    if (!canEdit) return [];
    return [
      { label: t("rename"), onSelect: () => setDialog({ kind: "rename-dashboard", dashboard: d }) },
      ...(spaces.length > 0 ? [{ label: t("moveDashboard"), onSelect: () => setDialog({ kind: "move", dashboard: d }) }] : []),
      {
        label: common("delete"),
        danger: true,
        onSelect: () => window.confirm(t("deleteDashboard", { name: d.title })) && void act(`/api/dashboards/${d.slug}`, "DELETE"),
      },
    ];
  }

  function spaceMenu(s: { id: string; name: string; roles?: Role[] }): ActionMenuItem[] {
    if (!canEdit) return [];
    return [
      { label: t("edit"), onSelect: () => setDialog({ kind: "edit-space", space: s }) },
      {
        label: common("delete"),
        danger: true,
        onSelect: () => {
          if (!window.confirm(t("deleteSpace", { name: s.name }))) return;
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
        <ActionMenu items={spaceMenu(s)} label={t("actionsFor", { name: s.name })} icon={<FolderIcon />} />
        <Link className="rp-folder-name" href={spaceHref(s.id)} draggable={false}>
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
      <span role="cell" data-label={t("reports")}>{d.placed.length}</span>
      <span role="cell" data-label={t("created")}>{stamp(d.createdAt)}</span>
      <span role="cell" data-label={t("owner")}>{d.ownerName}</span>
      <span role="cell" data-label={t("updated")}>{stamp(d.updatedAt)}</span>
      <span role="cell" className="rp-actions">
        <ActionMenu items={dashboardMenu(d)} label={t("actionsFor", { name: d.title })} />
      </span>
    </div>
  );

  const card = (d: BrowserDashboard) => (
    <div key={d.slug} className="db-card" {...drag(d)}>
      <Link href={`/dashboards/${d.slug}`} className="db-card-link" draggable={false}>
        {d.placed.length === 0 ? (
          <div className="db-thumb empty" aria-hidden="true">
            <span>{t("emptyTile")}</span>
          </div>
        ) : (
          (thumbs?.[d.slug] ?? <DashboardThumb placed={d.placed} />)
        )}
        <div className="db-card-body">
          <h3>{d.title}</h3>
          {d.description && <p className="db-card-desc">{d.description}</p>}
          <p className="db-card-meta">
            <span>{reportsOf(d)}</span>
            <span title={d.ownerName}>{t("updated")}: {f.dateTime(new Date(d.updatedAt), { dateStyle: "medium", timeZone: "Europe/Berlin" })}</span>
          </p>
        </div>
      </Link>
      {canEdit && (
        <span className="db-card-menu">
          <ActionMenu items={dashboardMenu(d)} label={t("actionsFor", { name: d.title })} />
        </span>
      )}
    </div>
  );

  // without the preview: the name only, like a report tile
  const tile = (d: BrowserDashboard) => (
    <div key={d.slug} className="rp-tile" {...drag(d)}>
      <ActionMenu items={dashboardMenu(d)} label={t("actionsFor", { name: d.title })} icon={<DashboardIcon />} />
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
      <span role="columnheader">{t("created")}</span>
      <span role="columnheader">{t("owner")}</span>
      <span role="columnheader">{t("updated")}</span>
      <span role="columnheader">{t("actions")}</span>
    </div>
  );

  const nothing = (current ? 0 : spaces.length) === 0 && dashboards.length === 0;
  const shownSpaces = current ? [] : spaces.filter((s) => matches(text, s.name, ...(s.titles ?? [])));
  const list = dashboards.filter((d) => matches(text, d.title, d.description, d.ownerName));
  const noMatch = !nothing && shownSpaces.length === 0 && list.length === 0;

  const dialogNode =
    dialog?.kind === "rename-dashboard" ? (
      <NameDialog
        title={t("renameDashboard")}
        label={t("dashboardName")}
        initial={dialog.dashboard.title}
        maxLength={160}
        onClose={() => setDialog(null)}
        onSave={(title) => (title === dialog.dashboard.title ? Promise.resolve(null) : call(`/api/dashboards/${dialog.dashboard.slug}`, "PUT", { title }))}
      />
    ) : dialog?.kind === "edit-space" ? (
      <SpaceEditDialog
        space={dialog.space}
        onClose={() => setDialog(null)}
        onSave={({ name, roles }) => call(`/api/dashboard-spaces/${dialog.space.id}`, "PUT", { name, roles })}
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
        <h2>{t("noDashboards")}</h2>
        <p className="empty">{t(canEdit ? "noDashboardsEdit" : "noDashboardsRead")}</p>
        <Link className="btn small" href="/reports">{t("browseReports")}</Link>
      </div>
    );
  }

  return (
    <div className="rp dbb">
      {current && (
        <nav className="rp-crumbs" aria-label={t("path")}>
          {/* dropping a dashboard here takes it out of the space */}
          <Link className="rp-crumb" href="/dashboards" draggable={false} title={canEdit ? t("spaceDrop") : t("dashboards")} {...drop(null)}>
            Dashboards
          </Link>
          <span aria-hidden="true">/</span>
          <b className="rp-name">
            <ActionMenu items={spaceMenu(current)} label={t("actionsFor", { name: current.name })} icon={<FolderIcon />} />
            {current.name}
          </b>
        </nav>
      )}
      <div className="rp-top">
        <span className="rl-search-wrap">
          <svg className="rl-search-icon" viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="11" cy="11" r="7" />
            <path d="m20 20-3.5-3.5" />
          </svg>
          <input className="rb-search rl-search" type="search" value={text} placeholder={t("filterDashboards")} aria-label={t("filterDashboards")} onChange={(e) => setText(e.target.value)} />
        </span>
        <span className="db-spacer" />
        {view === "grid" && <PreviewToggle preview={preview} onChange={choosePreview} />}
        <ViewSwitch view={view} onChange={chooseView} />
      </div>
      {errorNode}

      {current && nothing ? (
        <p className="empty rp-none">
          {t(canEdit ? "emptySpaceEdit" : "emptySpaceRead")}
        </p>
      ) : noMatch ? (
        <div className="rp-no-match" role="status">{t("noMatches", { query: text })} <button type="button" className="btn small quiet" onClick={() => setText("")}>{t("resetFilter")}</button></div>
      ) : view === "list" ? (
        <div className="rp-table dbb-table" role="table" aria-label={current ? t("spaceTable", { name: current.name }) : t("dashboards")}>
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
