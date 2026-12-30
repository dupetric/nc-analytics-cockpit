"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useFormatter, useLocale, useTranslations } from "next-intl";
import { ActionMenu, type ActionMenuItem } from "@/components/ActionMenu";
import type { SourceCubeLink as CubeLink } from "@/lib/cube/source-links";
import { type DataSource } from "@/lib/source-types";
import { fetchSettingsJson, formatSettingsError, toSettingsFetchError, type SettingsFetchError } from "./api";
import { SettingsLoadError } from "./SettingsLoadError";
import { SourceIcon } from "./SourceIcon";

import { followImport, jobLabel } from "@/components/data/import-job";

/** "Source Selection": what the source reads – the endpoint as host + path, or a local file path. */
function selectionOf(s: DataSource): { text: string; title?: string } {
  const conn = s.config.connection ?? {};
  if (s.kind === "db" || conn.db?.host) {
    const db = conn.db;
    if (!db?.host?.trim()) return { text: "–" };
    const port = db.port ? `:${db.port}` : "";
    const target = `${db.dialect}://${db.host.trim()}${port}/${(db.database ?? "").trim()}`;
    const sqlSnippet = (db.sql ?? "").trim().replace(/\s+/g, " ").slice(0, 140);
    return {
      text: target,
      title: sqlSnippet ? `${target}\n${sqlSnippet}` : target,
    };
  }
  if (s.kind === "sql" || (conn.sql ?? "").trim()) {
    const sql = (conn.sql ?? "").trim().replace(/\s+/g, " ");
    if (!sql) return { text: "–" };
    return {
      text: sql.length > 48 ? `${sql.slice(0, 48)}…` : sql,
      title: sql,
    };
  }
  const raw = (conn.url || conn.baseUrl || "").trim();
  if (!raw) return { text: "–" };
  if (raw.startsWith("/")) return { text: raw, title: raw };
  try {
    const u = new URL(raw);
    const path = u.pathname.replace(/\/$/, "");
    if (s.kind === "mcp" && conn.mcp?.prompt?.trim()) {
      const promptSnippet = conn.mcp.prompt.trim().slice(0, 120);
      return {
        text: `${u.host}${path}`,
        title: `MCP ${raw}\nPrompt: ${promptSnippet}`,
      };
    }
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
 * A source without a cube yet opens its settings at the Data Mapping tab,
 * where the cube is created – the same place eazyBI asks for it before the
 * first import. New sources and "Edit" use the same settings page
 * (/data/sources/new, /data/sources/{id}). Admin only; the routes check it again.
 */
export function SourcesSection({
  notice,
  embedded = false,
}: {
  notice?: { kind: "created" | "saved"; key: string };
  /** True when rendered inside /settings#sources (the outer section header already names the section). */
  embedded?: boolean;
}) {
  const t = useTranslations("settings.sources");
  const tErr = useTranslations("settings.loadError");
  const w = useTranslations("workspace");
  const common = useTranslations("common");
  const locale = useLocale();
  const format = useFormatter();
  const stamp = (iso: string, time = true) => format.dateTime(new Date(iso), {
    dateStyle: "medium", ...(time && { timeStyle: "short" }), timeZone: "Europe/Berlin",
  });
  const router = useRouter();
  const [sources, setSources] = useState<DataSource[]>([]);
  const [links, setLinks] = useState<CubeLink[]>([]);
  const [linksUnavailable, setLinksUnavailable] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<SettingsFetchError | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [flash, setFlash] = useState<{ text: string; href?: string } | null>(null);
  const [importing, setImporting] = useState<Record<string,string>>({});
  const watchers = useRef(new Map<string,AbortController>());
  useEffect(() => {
    const active = watchers.current;
    return () => { for(const controller of active.values()) controller.abort(); active.clear(); };
  }, []);
  // the last failed import per source key, shown in its status cell
  const [failed, setFailed] = useState<Record<string, string>>({});
  const reqIdRef = useRef(0);

  const load = useCallback(async () => {
    const reqId = ++reqIdRef.current;
    setLoading(true);
    try {
      const list = await fetchSettingsJson<DataSource[]>("/api/admin/sources");
      if (reqId !== reqIdRef.current) return;
      setSources(list);
      try {
        const nextLinks = await fetchSettingsJson<CubeLink[]>("/api/data/cubes/links");
        if (reqId === reqIdRef.current) {
          setLinks(nextLinks);
          setLinksUnavailable(false);
        }
      } catch {
        if (reqId === reqIdRef.current) setLinksUnavailable(true);
      }
      if (reqId !== reqIdRef.current) return;
      setLoaded(true);
      setLoadError(null);
    } catch (e) {
      if (reqId !== reqIdRef.current) return;
      setLoadError(toSettingsFetchError(e));
    } finally {
      if (reqId === reqIdRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    return () => {
      reqIdRef.current += 1;
    };
  }, [load]);

  const report = (e: unknown) => setError(formatSettingsError(e, tErr("actionFailed")));
  // one source can feed several cubes; import, status and menu use all of them
  const cubesOf = (s: DataSource) => links.filter((l) => l.sourceKey === s.key);
  const linkFor = (s: DataSource) => cubesOf(s)[0];

  async function patch(s: DataSource, body: Partial<Pick<DataSource, "name" | "enabled">>) {
    setError(null);
    try {
      await fetchSettingsJson(`/api/admin/sources/${s.id}`, { method: "PATCH", body: JSON.stringify(body) });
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
      await fetchSettingsJson(`/api/admin/sources/${s.id}`, { method: "DELETE" });
      await load();
    } catch (e) {
      report(e);
    }
  }

  async function runImport(s: DataSource) {
    const link = linkFor(s);
    // no cube yet: the cube is created in the Data Mapping step of the settings
    if (!link) return router.push(`/data/sources/${s.id}?tab=mapping`);
    setError(null);
    setFlash(null);
    if(watchers.current.has(s.key)) return;
    const controller = new AbortController();
    watchers.current.set(s.key, controller);
    const progress = (text:string) => setImporting(prev=>({...prev,[s.key]:text}));
    progress(t("queueing"));
    setFailed((f) => {
      const next = { ...f };
      delete next[s.key];
      return next;
    });
    try {
      const cubes = cubesOf(s);
      // Cubes sharing a physical source require only one refresh.
      const unique = [...new Map(cubes.map(c=>[c.sourceId,c])).values()];
      await Promise.all(unique.map(c=>followImport(c.cubeId,controller.signal,job=>progress(jobLabel(job, locale === "en")))));
      if (controller.signal.aborted) return;
      const label = cubes.map(c=>c.cubeLabel).join(", ");
      setFlash({text: t("importComplete", { label }), href: `/data/sources/${s.id}?tab=mapping`});
      await load();
    } catch (e) {
      if (!controller.signal.aborted) setFailed(f=>({...f,[s.key]:e instanceof Error ? e.message : tErr("actionFailed")}));
    } finally {
      if(watchers.current.get(s.key)===controller) {
        watchers.current.delete(s.key);
        controller.abort();
        progress("");
      }
    }
  }

  function menu(s: DataSource): ActionMenuItem[] {
    return [
      { label: t("rename"), onSelect: () => rename(s) },
      { label: t(s.enabled ? "disable" : "enable"), onSelect: () => void patch(s, { enabled: !s.enabled }) },
      ...cubesOf(s).map((c) => ({ label: cubesOf(s).length > 1 ? `${t("openMapping")}: ${c.cubeLabel}` : t("openMapping"), onSelect: () => router.push(`/data/${c.cubeId}`) })),
      { label: common("delete"), danger: true, onSelect: () => void remove(s) },
    ];
  }

  function status(s: DataSource) {
    const link = linkFor(s);
    if (importing[s.key]) return <span role="status" className="sd-status-meta">{importing[s.key]}</span>;
    const err = failed[s.key];
    if (err) {
      return (
        <>
          <span className="pill-tag bad">{t("checkImport")}</span>
          <span className="sd-status-meta err" title={err}>
            {err}
          </span>
        </>
      );
    }
    const last = link && (
      <span className="sd-status-meta" title={link.importedBy}>
        {w("rowsAsOf", { n: format.number(link.rowCount), date: stamp(link.asOf) })}
      </span>
    );
    if (!s.enabled)
      return (
        <>
          <span className="pill-tag">{common("disabled")}</span>
          {last}
        </>
      );
    if (linksUnavailable) return <span className="pill-tag">{common("unknown")}</span>;
    if (!link) return <span className="pill-tag">{t("notImported")}</span>;
    return (
      <>
        <span className="pill-tag good">{t("imported")}</span>
        {last}
      </>
    );
  }

  // the settings page sends people back with ?created=<key> or ?saved=<key>
  const noticeSource = notice && sources.find((s) => s.key === notice.key);
  const shown =
    flash ?? (noticeSource ? { text: notice.kind === "created" ? t("created", { name: noticeSource.name }) : t("saved") } : null);

  if (!loaded && loadError) {
    return (
      <section className="settings-section">
        {!embedded && (
          <div className="section-head">
            <h2>{t("configuredSources")}</h2>
          </div>
        )}
        <SettingsLoadError error={loadError} onRetry={() => void load()} retrying={loading} />
      </section>
    );
  }

  return (
    <section className="settings-section">
      <div className="section-head">
        {embedded ? (
          <span className="hint-text">
            {loaded ? `${t("allTitle")} (${sources.length})` : t("allTitle")}
          </span>
        ) : (
          <h2>
            {t("configuredSources")} {loaded && <span className="count">{sources.length}</span>}
          </h2>
        )}
        <div className="section-actions">
          {embedded && (
            <Link className="btn" href="/data">
              {t("openSourceData")}
            </Link>
          )}
          {loaded && (
            <Link className="btn primary" href="/data/sources/new">
              + {t("wizard.addButton")}
            </Link>
          )}
        </div>
      </div>

      {error && (
        <p className="settings-alert error" role="alert">
          {error}
        </p>
      )}
      {loaded && linksUnavailable && sources.length > 0 && (
        <div className="settings-alert settings-alert-rich" role="status">
          {t("linksUnavailable")}
          <button type="button" className="btn small" disabled={loading} onClick={() => void load()}>{w("retry")}</button>
        </div>
      )}
      {shown && (
        <p className="success-text" role="status">
          {shown.text}
          {"href" in shown && shown.href && (
            <>
              {" "}
              <Link href={shown.href}>{t("openArea")}</Link>
            </>
          )}
        </p>
      )}

      <div className="table-card">
        {!loaded ? (
          <p className="empty-text">{common("loading")}</p>
        ) : sources.length === 0 ? (
          <p className="empty-text">
            {t("none")} {t("connectFirst")}
          </p>
        ) : (
          <div className="tablewrap">
            <table className="admin-table sd-sources">
              <thead>
                <tr>
                   <th>{w("source")}</th>
                   <th>{w("selection")}</th>
                   <th>{w("created")}</th>
                  <th>Cube</th>
                  <th>Status</th>
                   <th className="row-actions">{w("actions")}</th>
                </tr>
              </thead>
              <tbody>
                {sources.map((s) => {
                  const link = linkFor(s);
                  const sel = selectionOf(s);
                  const busy = Boolean(importing[s.key]);
                  return (
                    <tr key={s.id} className={s.enabled ? undefined : "off"}>
                       <td>
                        <span className="sd-app">
                          <span className="sd-app-icon">
                            <SourceIcon kind={s.kind} />
                          </span>
                          <span className="sd-app-text">
                            <b className="sd-name">{s.name}</b>
                          </span>
                        </span>
                      </td>
                       <td data-label={w("selection")}>
                        <span className="sd-selection" title={sel.title}>
                          {sel.text}
                        </span>
                      </td>
                       <td data-label={w("created")} title={stamp(s.createdAt)}>{stamp(s.createdAt, false)}</td>
                      <td data-label="Cube">
                        {link ? (
                          <span className="sd-cube-list">
                            {cubesOf(s).map((c) => (
                              <Link key={c.cubeId} href={`/data/sources/${s.id}?tab=mapping`}>
                                {c.cubeLabel}
                              </Link>
                            ))}
                          </span>
                        ) : (
                           <span className="empty-text">{linksUnavailable ? common("unknown") : t("dataAreaNone")}</span>
                        )}
                      </td>
                      <td data-label="Status">
                        <span className="sd-status">{status(s)}</span>
                      </td>
                       <td className="row-actions" data-label={w("actions")}>
                        <span className="sd-row-actions">
                          <button
                            type="button"
                            className="btn small"
                             disabled={busy || !s.enabled || linksUnavailable}
                             title={!s.enabled ? common("disabled") : linksUnavailable ? t("linksUnavailable") : link ? t("refresh") : t("openMapping")}
                            onClick={() => void runImport(s)}
                          >
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                              <path d="M12 3v12M7 10l5 5 5-5M5 21h14" />
                            </svg>
                             {busy ? w("importing") : link || linksUnavailable ? "Import" : t("openMapping")}
                          </button>
                          <Link className="btn small" href={`/data/sources/${s.id}`}>
                             {w("edit")}
                          </Link>
                           <ActionMenu items={menu(s)} label={w("actionsFor", { name: s.name })} />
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
