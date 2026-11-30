"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { ActionMenu, type ActionMenuItem } from "@/components/ActionMenu";
import { fmt } from "@/components/format";
import { type DataSource } from "@/lib/source-types";
import { SourceIcon } from "./SourceIcon";
import { SourceDialog } from "./SourceDialog";
import { SourceSetupWizard } from "./SourceSetupWizard";

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { headers: { "Content-Type": "application/json" }, ...init });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const body = await res.json();
      msg = typeof body?.error === "string" ? body.error : msg;
    } catch {
      /* ignore */
    }
    throw new Error(msg);
  }
  return res.status === 204 ? (undefined as T) : ((await res.json()) as T);
}

/** The cube fed by a saved source and the state of its last import (GET /api/data/cubes/links). */
type CubeLink = {
  cubeId: string;
  cubeLabel: string;
  sourceId: string;
  sourceKey: string;
  sourceName?: string;
  kind: "api";
  asOf: string;
  rowCount: number;
  importedBy?: string;
};

/** Answer of POST /api/data/cubes/{id}/refresh (only the fields the UI needs). */
type RefreshResult = {
  ok: boolean;
  rowCount: number;
  asOf: string;
};

const WHEN = new Intl.DateTimeFormat("de-DE", {
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "Europe/Berlin",
});
const DAY = new Intl.DateTimeFormat("de-DE", { day: "2-digit", month: "2-digit", year: "numeric", timeZone: "Europe/Berlin" });

/** "Source Selection": what the source reads – the endpoint as host + path, or a local file path. */
function selectionOf(s: DataSource): { text: string; title?: string } {
  const conn = s.config.connection ?? {};
  const raw = (conn.url || conn.baseUrl || "").trim();
  if (!raw) return { text: "–" };
  if (raw.startsWith("/")) return { text: raw, title: raw };
  try {
    const u = new URL(raw);
    const path = u.pathname.replace(/\/$/, "");
    return { text: `${u.host}${path}`, title: `${conn.method ?? "GET"} ${raw}` };
  } catch {
    return { text: raw, title: raw };
  }
}

/**
 * "Source applications" of the Source Data page, laid out like the eazyBI tab:
 * one row per connected source with Application, Source Selection, Created,
 * Cube, Status and the actions Import, Edit and ⋯ (rename, enable/disable,
 * open mapping, delete).
 *
 * "Import" reloads the cube fed by the source (POST /api/data/cubes/{id}/refresh).
 * A source without a cube yet opens its settings at the Data Mapping step,
 * where the cube is created – the same place eazyBI asks for it before the
 * first import. Admin only; the routes check it again.
 */
export function SourcesSection() {
  const t = useTranslations("settings.sources");
  const [sources, setSources] = useState<DataSource[]>([]);
  const [links, setLinks] = useState<CubeLink[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [flash, setFlash] = useState<{ text: string; cubeId?: string } | null>(null);
  const [editing, setEditing] = useState<{ source: DataSource; step: 1 | 2 | 3 } | null>(null);
  const [wizardOpen, setWizardOpen] = useState(false);
  const [importing, setImporting] = useState<string | null>(null);
  // the last failed import per source key, shown in its status cell
  const [failed, setFailed] = useState<Record<string, string>>({});

  async function load() {
    setSources(await fetchJson<DataSource[]>("/api/admin/sources"));
    try {
      setLinks(await fetchJson<CubeLink[]>("/api/data/cubes/links"));
    } catch {
      /* without the links the table still lists the sources; the cube column shows "kein Cube" */
    }
    setLoaded(true);
  }

  useEffect(() => {
    load().catch((e) => {
      setError(e instanceof Error ? e.message : String(e));
      setLoaded(true);
    });
  }, []);

  const report = (e: unknown) => setError(e instanceof Error ? e.message : String(e));
  const linkFor = (s: DataSource) => links.find((l) => l.sourceKey === s.key);

  async function patch(s: DataSource, body: Partial<Pick<DataSource, "name" | "enabled">>) {
    setError(null);
    try {
      await fetchJson(`/api/admin/sources/${s.id}`, { method: "PATCH", body: JSON.stringify(body) });
      await load();
    } catch (e) {
      report(e);
    }
  }

  function rename(s: DataSource) {
    const name = window.prompt(t("renameFor", { name: s.name }), s.name)?.trim();
    if (name && name !== s.name) void patch(s, { name });
  }

  async function remove(s: DataSource) {
    if (!window.confirm(t("confirmDelete", { name: s.name }))) return;
    setError(null);
    try {
      await fetchJson(`/api/admin/sources/${s.id}`, { method: "DELETE" });
      await load();
    } catch (e) {
      report(e);
    }
  }

  async function runImport(s: DataSource) {
    const link = linkFor(s);
    // no cube yet: the cube is created in the Data Mapping step of the settings
    if (!link) return setEditing({ source: s, step: 3 });
    setError(null);
    setFlash(null);
    setImporting(s.key);
    setFailed((f) => {
      const next = { ...f };
      delete next[s.key];
      return next;
    });
    try {
      const res = await fetchJson<RefreshResult>(`/api/data/cubes/${link.cubeId}/refresh`, { method: "POST" });
      setFlash({ text: t("refreshed", { label: link.cubeLabel, rows: fmt(res.rowCount), asOf: WHEN.format(new Date(res.asOf)) }), cubeId: link.cubeId });
      await load();
    } catch (e) {
      setFailed((f) => ({ ...f, [s.key]: e instanceof Error ? e.message : String(e) }));
    } finally {
      setImporting(null);
    }
  }

  function menu(s: DataSource): ActionMenuItem[] {
    const link = linkFor(s);
    return [
      { label: "Rename", onSelect: () => rename(s) },
      { label: s.enabled ? "Disable" : "Enable", onSelect: () => void patch(s, { enabled: !s.enabled }) },
      ...(link ? [{ label: "Open mapping", onSelect: () => (window.location.href = `/data/${link.cubeId}`) }] : []),
      { label: "Delete", danger: true, onSelect: () => void remove(s) },
    ];
  }

  function status(s: DataSource) {
    const link = linkFor(s);
    if (importing === s.key) return <span className="pill-tag brand">Import läuft …</span>;
    const err = failed[s.key];
    if (err) {
      return (
        <>
          <span className="pill-tag bad">Import fehlgeschlagen</span>
          <span className="sd-status-meta err" title={err}>
            {err}
          </span>
        </>
      );
    }
    const last = link && (
      <span className="sd-status-meta" title={link.importedBy ? `Importiert von ${link.importedBy}` : undefined}>
        {fmt(link.rowCount)} Zeilen, {WHEN.format(new Date(link.asOf))}
      </span>
    );
    if (!s.enabled)
      return (
        <>
          <span className="pill-tag">Deaktiviert</span>
          {last}
        </>
      );
    if (!link) return <span className="pill-tag">Nicht importiert</span>;
    return (
      <>
        <span className="pill-tag good">Importiert</span>
        {last}
      </>
    );
  }

  if (wizardOpen) {
    return (
      <section className="settings-section">
        <SourceSetupWizard
          onDone={(created, cubeId) => {
            setWizardOpen(false);
            setFlash(cubeId ? { text: t("created", { name: created.name }), cubeId } : { text: t("created", { name: created.name }) });
            load().catch(report);
          }}
          onCancel={() => setWizardOpen(false)}
        />
      </section>
    );
  }

  return (
    <section className="settings-section">
      <div className="section-head">
        <h2>{t("allTitle")}</h2>
        <div className="section-actions">
          <button type="button" className="btn primary" onClick={() => setWizardOpen(true)}>
            + {t("wizard.addButton")}
          </button>
        </div>
      </div>

      {error && (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
      {flash && (
        <p className="success-text" role="status">
          {flash.text}
          {flash.cubeId && (
            <>
              {" "}
              <Link href={`/data/${flash.cubeId}`}>{t("openArea")}</Link>
            </>
          )}
        </p>
      )}

      {editing && (
        <SourceDialog
          source={editing.source}
          initialStep={editing.step}
          linked={linkFor(editing.source) ?? null}
          // closing reloads the list: an import or a new cube from inside the dialog changes the status
          onClose={() => {
            setEditing(null);
            load().catch(report);
          }}
          onAreaCreated={() => load().catch(report)}
        />
      )}

      <div className="card sd-table-card">
        {!loaded ? (
          <p className="empty-text">Wird geladen …</p>
        ) : sources.length === 0 ? (
          <p className="empty-text">
            {t("none")} Über „+ {t("wizard.addButton")}“ verbindest du die erste Quelle.
          </p>
        ) : (
          <div className="tablewrap">
            <table className="admin-table sd-sources">
              <thead>
                <tr>
                  <th>Application</th>
                  <th>Source Selection</th>
                  <th>Created</th>
                  <th>Cube</th>
                  <th>Status</th>
                  <th className="row-actions">Actions</th>
                </tr>
              </thead>
              <tbody>
                {sources.map((s) => {
                  const link = linkFor(s);
                  const sel = selectionOf(s);
                  const busy = importing === s.key;
                  return (
                    <tr key={s.id} className={s.enabled ? undefined : "off"}>
                      <td data-label="Application">
                        <span className="sd-app">
                          <span className="sd-app-icon">
                            <SourceIcon kind={s.kind} />
                          </span>
                          <span className="sd-app-text">
                            <b className="sd-name">{s.name}</b>
                            <span className="sd-key">
                              {t(`types.${s.kind}`)} · <span className="mono">{s.key}</span>
                            </span>
                          </span>
                        </span>
                      </td>
                      <td data-label="Source Selection">
                        <span className="sd-selection" title={sel.title}>
                          {sel.text}
                        </span>
                      </td>
                      <td data-label="Created" title={WHEN.format(new Date(s.createdAt))}>{DAY.format(new Date(s.createdAt))}</td>
                      <td data-label="Cube">{link ? <Link href={`/data/${link.cubeId}`}>{link.cubeLabel}</Link> : <span className="empty-text">{t("dataAreaNone")}</span>}</td>
                      <td data-label="Status">
                        <span className="sd-status">{status(s)}</span>
                      </td>
                      <td className="row-actions" data-label="Actions">
                        <span className="sd-row-actions">
                          <button
                            type="button"
                            className="btn small"
                            disabled={importing !== null || !s.enabled}
                            title={!s.enabled ? "Die Quelle ist deaktiviert." : link ? `Daten neu in „${link.cubeLabel}“ laden` : "Noch kein Cube: öffnet das Data Mapping, um einen anzulegen"}
                            onClick={() => void runImport(s)}
                          >
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                              <path d="M12 3v12M7 10l5 5 5-5M5 21h14" />
                            </svg>
                            {busy ? "Importiert …" : "Import"}
                          </button>
                          <button type="button" className="btn small" onClick={() => setEditing({ source: s, step: 1 })}>
                            Edit
                          </button>
                          <ActionMenu items={menu(s)} label={`Weitere Aktionen für ${s.name}`} />
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
}
