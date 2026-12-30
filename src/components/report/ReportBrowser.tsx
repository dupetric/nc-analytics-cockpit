"use client";

import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { useFormatter, useLocale, useTranslations } from "next-intl";
import { Dialog } from "@/components/Dialog";
import { NameDialog } from "@/components/NameDialog";
import { ActionMenu, type ActionMenuItem } from "@/components/ActionMenu";
import { CockpitMarkOutline } from "@/components/CockpitMarkOutline";
import { NewReportButton } from "@/components/report/NewReportButton";
import { ViewSwitch, type View } from "@/components/ViewSwitch";
import type { ReportCard as Report } from "@/lib/report/reader";
import { ROLES, type Role } from "@/lib/roles";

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

export type BrowserCube = {
  id: string;
  label: string;
  builtin: boolean;
  sizeBytes?: number;
  lastImport?: string;
};
export type BrowserFolder = { id: string; cube: string; name: string; roles: Role[] };

const VIEW_KEY = "cockpit-reports-view";
const OTHER = "";
function formatBytes(bytes?: number): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return "–";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx++;
  }
  return `${value.toFixed(1)} ${units[idx]}`;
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
    <>
      {/* the design decides which cube icon shows (globals.css, [data-design]) */}
      <svg viewBox="0 0 24 24" aria-hidden="true" className="rb-icon cube-mark-netcup">
        <path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16zM3.27 6.96 12 12.01l8.73-5.05M12 22.08V12" />
      </svg>
      <CockpitMarkOutline className="rb-icon cube-mark-anexia" />
    </>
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
  const t = useTranslations("workspace");
  const common = useTranslations("common");
  const roleLabel = useTranslations("settings.profile.roles");
  const [roles, setRoles] = useState<Role[]>(folder?.roles ?? []);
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
    <Dialog title={t(folder ? "editFolder" : "newFolder")} onClose={() => !busy && onClose()} onSubmit={submit}>
        <label className="eb-field">
          {t("folderName")}
          <input className="dm-input" value={name} maxLength={80} data-autofocus onChange={(e) => setName(e.target.value)} />
        </label>
        {folder && (
          <div className="rp-roles">
            <span className="rp-roles-label">{t("roles")}</span>
            <p className="dm-muted">{t("rolesHint")}</p>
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
        )}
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
    </Dialog>
  );
}

/** Confirms clearing all data of a custom cube (definition, reports and members stay). */
function EmptyCubeDialog({
  cube,
  onClose,
  onEmpty,
}: {
  cube: BrowserCube;
  onClose: () => void;
  onEmpty: () => Promise<string | null>;
}) {
  const t = useTranslations("workspace");
  const common = useTranslations("common");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    if (busy) return;
    setBusy(true);
    const err = await onEmpty();
    setBusy(false);
    if (err) setError(err);
    else onClose();
  }

  return (
    <Dialog title={t("clearQuestion", { name: cube.label })} onClose={() => !busy && onClose()} onSubmit={submit}>
        <p className="dm-muted">{t("clearHint")}</p>
        {error && (
          <p className="rb-state err" role="alert">
            {error}
          </p>
        )}
        <div className="rp-dialog-actions">
          <button type="button" className="btn small quiet" disabled={busy} data-autofocus onClick={onClose}>
            {common("cancel")}
          </button>
          <button type="submit" className="btn small primary danger" disabled={busy}>
            {t(busy ? "clearing" : "emptyCubeAction")}
          </button>
        </div>
    </Dialog>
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
  const t = useTranslations("workspace");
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
        setErr(out?.error ?? t("importError"));
        return;
      }
      router.refresh();
    } catch {
      setErr(t("invalidFile"));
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
          {busy ? t("importing") : "Import"}
        </button>
        <span className="btn-sep" aria-hidden="true" />
        <a
          className="btn small"
          href={`/api/reports/export-all?cube=${encodeURIComponent(cube ?? "other")}`}
          title={t("exportHint")}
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
  const t = useTranslations("workspace");
  const common = useTranslations("common");
  const locale = useLocale();
  const f = useFormatter();
  const when = (iso?: string) => iso && Number.isFinite(Date.parse(iso))
    ? f.dateTime(new Date(iso), { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/Berlin" }) : "–";
  const [view, setView] = useState<View>("list");
  const [cube, setCube] = useState("all");
  const [text, setText] = useState("");
  const [cubeSearch, setCubeSearch] = useState<Record<string, string>>({});
  // the folder the user stepped into; null = the overview of all cubes
  const [inside, setInside] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ slug: string; title: string } | null>(null);
  const [renamingCube, setRenamingCube] = useState<BrowserCube | null>(null);
  const [emptying, setEmptying] = useState<BrowserCube | null>(null);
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
        return data?.error ?? t("failed");
      }
      router.refresh();
      return null;
    } catch {
      return t("networkError");
    }
  }

  async function act(url: string, method: "PUT" | "POST" | "DELETE", body?: unknown) {
    const err = await call(url, method, body);
    if (err) setError(err);
  }

  const grouped = useMemo(() => {
    const known = new Set(cubes.map(c => c.id));
    const groups = new Map<string, Report[]>();
    for (const r of [...reports].sort((a, b) => a.title.localeCompare(b.title, locale))) {
      const id = r.cubeId && known.has(r.cubeId) ? r.cubeId : OTHER;
      const members = groups.get(id);
      if (members) members.push(r);
      else groups.set(id, [r]);
    }
    return groups;
  }, [reports, cubes, locale]);
  const needle = text.trim().toLocaleLowerCase(locale);
  const filter = (items: Report[], term: string) => term
    ? items.filter(r => `${r.title} ${r.ownerName ?? ""}`.toLocaleLowerCase(locale).includes(term))
    : items;
  const sections = [
    ...cubes.filter((c) => cube === "all" || c.id === cube),
    ...(cube === "all" && grouped.has(OTHER) ? [{ id: OTHER, label: t("otherReports"), builtin: true } satisfies BrowserCube] : []),
  ].map(section => {
    const items = grouped.get(section.id) ?? [];
    return { section, matches: filter(items, needle), total: items.length };
  }).filter(({ matches }) => !needle || matches.length > 0);

  function cubeMenu(c: BrowserCube): ActionMenuItem[] {
    return [
      { label: t("rename"), onSelect: () => setRenamingCube(c) },
      { label: t("emptyCubeAction"), danger: true, onSelect: () => setEmptying(c) },
      {
        label: common("delete"),
        danger: true,
        onSelect: () => {
          if (!window.confirm(t("deleteCube", { name: c.label }))) return;
          void call(`/api/cubes/${encodeURIComponent(c.id)}`, "DELETE").then((err) => {
            if (err) setError(err);
            else if (cube === c.id) setCube("all");
          });
        },
      },
    ];
  }

  function reportMenu(r: Report): ActionMenuItem[] {
    const items: ActionMenuItem[] = [];
    if (r.source === "editor" && r.editable) {
      items.push({ label: t("rename"), onSelect: () => setRenaming({ slug: r.slug, title: r.title }) });
      items.push({ label: t(r.private ? "makePublic" : "makePrivate"), onSelect: () => void act(`/api/reports/${r.slug}`, "PUT", { private: !r.private }) });
    }
    items.push({ label: t("exportDefinition"), onSelect: () => (window.location.href = `/api/reports/${r.slug}/export`) });
    if (r.source === "editor" && r.editable) {
      items.push({
        label: common("delete"),
        danger: true,
        onSelect: () => window.confirm(t("deleteReport", { name: r.title })) && void act(`/api/reports/${r.slug}`, "DELETE"),
      });
    }
    return items;
  }

  function folderMenu(f: BrowserFolder): ActionMenuItem[] {
    if (!canEdit) return [];
    return [
      { label: t("edit"), onSelect: () => setDialog({ cube: f.cube, folder: f }) },
      {
        label: common("delete"),
        danger: true,
        onSelect: () => window.confirm(t("deleteFolder", { name: f.name })) && void act(`/api/report-folders/${f.id}`, "DELETE"),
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
          aria-label={t("newName")}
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
        {r.status === "draft" && <span className="pill-tag">{t("draft")}</span>}
        {r.private && <span className="pill-tag">{t("private")}</span>}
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
      <span role="cell" data-label={t("created")}>{when(r.createdAt)}</span>
      <span role="cell" data-label={t("owner")}>{r.ownerName ?? "–"}</span>
      <span role="cell" data-label={t("updated")}>{when(r.updatedAt)}</span>
      <span role="cell" data-label={t("updatedBy")}>{r.updatedByName ?? "–"}</span>
      <span role="cell" className="rp-actions">
        <ActionMenu items={reportMenu(r)} label={t("actionsFor", { name: r.title })} />
      </span>
    </div>
  );

  const tile = (r: Report) => (
    <div key={r.slug} className="rp-tile" {...drag(r)}>
      <ActionMenu items={reportMenu(r)} label={t("actionsFor", { name: r.title })} icon={<ReportIcon />} />
      <span className="rp-name">{name(r)}</span>
    </div>
  );

  const viewSwitch = <ViewSwitch view={view} onChange={chooseView} />;

  const tableHead = (
    <div className="rp-row rp-head" role="row">
      <span role="columnheader">Name</span>
      <span role="columnheader">{t("created")}</span>
      <span role="columnheader">{t("owner")}</span>
      <span role="columnheader">{t("updated")}</span>
      <span role="columnheader">{t("updatedBy")}</span>
      <span role="columnheader">{t("actions")}</span>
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

  const renameCubeNode = renamingCube && (
    <NameDialog
      title={t("renameCube")}
      label={t("cubeName")}
      initial={renamingCube.label}
      onClose={() => setRenamingCube(null)}
      onSave={(label) => call(`/api/cubes/${encodeURIComponent(renamingCube.id)}`, "PUT", { label })}
    />
  );

  const emptyingNode = emptying && (
    <EmptyCubeDialog
      cube={emptying}
      onClose={() => setEmptying(null)}
      onEmpty={() => call(`/api/cubes/${encodeURIComponent(emptying.id)}/empty`, "POST")}
    />
  );

  const folderHead = (f: BrowserFolder) => (
    <div key={f.id} className={`rp-folder ${view === "list" ? "rp-row" : "rp-tile"}`} role={view === "list" ? "row" : undefined} {...drop(f.cube, f.id)}>
      <span className="rp-name" role={view === "list" ? "cell" : undefined}>
        <ActionMenu items={folderMenu(f)} label={t("actionsFor", { name: f.name })} icon={<FolderIcon />} />
        <button type="button" className="rp-folder-name" title={t("openFolder")} onClick={() => setInside(f.id)}>
          {f.name}
        </button>
      </span>
    </div>
  );

  const current = inside ? folders.find((f) => f.id === inside) : undefined;
  if (current) {
    const cubeLabel = cubes.find((c) => c.id === current.cube)?.label ?? current.cube;
    const content = (grouped.get(current.cube) ?? []).filter(r => r.folder === current.id);
    return (
      <div className="rp">
        <nav className="rp-crumbs" aria-label={t("path")}>
          <button type="button" className="rp-crumb" onClick={() => { setCube("all"); setInside(null); }}>
            {t("reports")}
          </button>
          <span aria-hidden="true">/</span>
          {/* dropping a report here takes it out of the folder */}
          <button type="button" className="rp-crumb" onClick={() => { setCube(current.cube); setInside(null); }} {...drop(current.cube, null)}>
            {cubeLabel}
          </button>
          <span aria-hidden="true">/</span>
          <b className="rp-name">
            <ActionMenu items={folderMenu(current)} label={t("actionsFor", { name: current.name })} icon={<FolderIcon />} />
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
          <p className="empty rp-none">{t("folderEmpty")}</p>
        ) : view === "list" ? (
          <div className="rp-table" role="table" aria-label={t("inFolder", { name: current.name })}>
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
      <div className="rp-top report-filters">
        <label className="rp-select">
          {t("cube")}
          <select className="select" value={cube} onChange={(e) => setCube(e.target.value)}>
            <option value="all">{t("allCubes")}</option>
            {cubes.map((c) => (
              <option key={c.id} value={c.id}>
                {c.label}
              </option>
            ))}
          </select>
        </label>
        <span className="rl-search-wrap">
          <svg className="rl-search-icon" viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="11" cy="11" r="7" />
            <path d="m20 20-3.5-3.5" />
          </svg>
          <input className="rb-search rl-search" type="search" value={text} placeholder={t("filter")} aria-label={t("filter")} onChange={(e) => setText(e.target.value)} />
        </span>
        {viewSwitch}
      </div>
      {error && (
        <p className="rb-state err" role="alert">
          {error}
        </p>
      )}

      {needle && sections.length === 0 && (
        <div className="rp-no-match" role="status">
          {t("noMatches", { query: text })}
          <button type="button" className="btn small quiet" onClick={() => setText("")}>{t("resetFilter")}</button>
        </div>
      )}
      {sections.map(({ section, matches, total }) => {
        const isRealCube = section.id !== OTHER;
        const localNeedle = isRealCube ? (cubeSearch[section.id] ?? "").trim() : "";
        const all = filter(matches, localNeedle.toLocaleLowerCase(locale));
        // A report filter includes matches inside folders, without requiring another click.
        const own = needle || localNeedle ? [] : folders.filter((f) => f.cube === section.id).sort((a, b) => a.name.localeCompare(b.name, locale));
        const root = all.filter((r) => !r.folder || !own.some((f) => f.id === r.folder));
        const empty = all.length === 0 && own.length === 0;
        return (
          <section key={section.id || "other"} className="rp-cube">
            {isRealCube ? (
              <header className="section-head rp-cube-head" {...drop(section.id, null)}>
                <div className="rp-cube-row">
                  <h2>
                    <CubeIcon />
                    {section.label}
                    <span className="count">{needle || localNeedle ? `${all.length} / ${total}` : total}</span>
                  </h2>
                  {canEdit && !section.builtin && (
                    <ActionMenu items={cubeMenu(section)} label={t("actionsFor", { name: section.label })} />
                  )}
                  {!section.builtin && (
                    <span className="rp-cube-meta">
                      <span>{formatBytes(section.sizeBytes)}</span>
                      <span aria-hidden="true">·</span>
                      <span>{t("lastImport", { date: when(section.lastImport) })}</span>
                    </span>
                  )}
                </div>
                <details className="rp-tools">
                  <summary>{localNeedle ? t("filterActive", { term: localNeedle }) : t("cubeTools")}</summary>
                  <div className="section-actions rp-cube-actions">
                    {canEdit && defaultTeam && <NewReportButton defaultTeam={defaultTeam} cube={section.id} small />}
                    {canEdit && <button type="button" className="btn small" onClick={() => setDialog({ cube: section.id, folder: null })}>{t("newFolder")}</button>}
                    {canEdit && defaultTeam && <CubeTransfer cube={section.id} count={total} />}
                    <input
                      className="rb-search rp-cube-search"
                      type="search"
                      value={cubeSearch[section.id] ?? ""}
                      placeholder={t("cubeFilter")}
                      aria-label={t("filterIn", { name: section.label })}
                      onChange={(e) => setCubeSearch((prev) => ({ ...prev, [section.id]: e.target.value }))}
                    />
                  </div>
                </details>
              </header>
            ) : (
              <header className="section-head">
                <h2>{section.label}</h2>
                <div className="section-actions">
                  {canEdit && defaultTeam && <CubeTransfer cube={null} count={total} />}
                </div>
              </header>
            )}
            {empty && localNeedle ? (
              <div className="rp-no-match" role="status">
                {t("noMatches", { query: localNeedle })}
                <button type="button" className="btn small quiet" onClick={() => setCubeSearch(prev => ({ ...prev, [section.id]: "" }))}>{t("resetFilter")}</button>
              </div>
            ) : empty ? (
              <p className="empty rp-none">{t("emptyCube")}</p>
            ) : view === "list" ? (
              <div className="rp-table" role="table" aria-label={t("inFolder", { name: section.label })}>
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
      {renameCubeNode}
      {emptyingNode}
    </div>
  );
}
