"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { type DataSource, type SourceKind } from "@/lib/source-types";
import { SourceIcon } from "./SourceIcon";
import { SourceDialog } from "./SourceDialog";
import { SourceSetupWizard } from "./SourceSetupWizard";
import { LinkedDataArea } from "./SourceDataAreaPanel";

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

/** A3: verknüpfte Cubes pro gespeicherter Quelle. */
type CubeLink = {
  cubeId: string;
  cubeLabel: string;
  sourceId: string;
  sourceKey: string;
  sourceName?: string;
  kind: "api";
};

/** A2-Antwort (nur die Felder, die die UI braucht). */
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

export function SourcesSection() {
  const t = useTranslations("settings.sources");
  const tc = useTranslations("common");
  const [sources, setSources] = useState<DataSource[]>([]);
  const [links, setLinks] = useState<CubeLink[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [flash, setFlash] = useState<{ text: string; cubeId?: string } | null>(null);
  const [openSource, setOpenSource] = useState<DataSource | null>(null);
  const [wizardOpen, setWizardOpen] = useState(false);
  const [refreshingKey, setRefreshingKey] = useState<string | null>(null);

  async function load() {
    setSources(await fetchJson<DataSource[]>("/api/admin/sources"));
    try {
      setLinks(await fetchJson<CubeLink[]>("/api/data/cubes/links"));
    } catch {
      /* A3-Ausfall blockiert die Quellenliste nicht – die Spalte zeigt dann „kein Cube“. */
    }
  }

  useEffect(() => {
    load().catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, []);

  function linkFor(s: DataSource): CubeLink | undefined {
    return links.find((l) => l.sourceKey === s.key);
  }

  async function toggleEnabled(s: DataSource) {
    setError(null);
    try {
      await fetchJson(`/api/admin/sources/${s.id}`, { method: "PATCH", body: JSON.stringify({ enabled: !s.enabled }) });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function rename(s: DataSource) {
    const name = window.prompt(t("renameFor", { name: s.name }), s.name);
    if (!name || name === s.name) return;
    setError(null);
    try {
      await fetchJson(`/api/admin/sources/${s.id}`, { method: "PATCH", body: JSON.stringify({ name }) });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function remove(s: DataSource) {
    if (!window.confirm(t("confirmDelete", { name: s.name }))) return;
    setError(null);
    try {
      await fetchJson(`/api/admin/sources/${s.id}`, { method: "DELETE" });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  /** A2: verknüpften Cube neu laden (deutscher Erfolg-/Fehler-Flash). */
  async function refreshArea(s: DataSource, link: CubeLink) {
    setError(null);
    setFlash(null);
    setRefreshingKey(s.key);
    try {
      const res = await fetchJson<RefreshResult>(`/api/data/cubes/${link.cubeId}/refresh`, { method: "POST" });
      setFlash({ text: t("refreshed", { label: link.cubeLabel, rows: res.rowCount, asOf: WHEN.format(new Date(res.asOf)) }) });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRefreshingKey(null);
    }
  }

  if (wizardOpen) {
    return (
      <section className="settings-section">
        <SourceSetupWizard
          onDone={(created, cubeId) => {
            setWizardOpen(false);
            setFlash(cubeId ? { text: t("created", { name: created.name }), cubeId } : { text: t("created", { name: created.name }) });
            load().catch((e) => setError(e instanceof Error ? e.message : String(e)));
          }}
          onCancel={() => setWizardOpen(false)}
        />
      </section>
    );
  }

  return (
    <section className="settings-section">
      {error && <p className="error-text">{error}</p>}
      {flash && (
        <p className="success-text">
          {flash.text}
          {flash.cubeId && (
            <>
              {" · "}
              <Link href={`/data/${flash.cubeId}`}>{t("openArea")}</Link>
            </>
          )}
        </p>
      )}

      {openSource && (
        <SourceDialog
          source={openSource}
          linked={linkFor(openSource) ?? null}
          onClose={() => setOpenSource(null)}
          onAreaCreated={() => {
            load().catch((e) => setError(e instanceof Error ? e.message : String(e)));
          }}
        />
      )}

      <div className="section-head">
        <h2>{t("allTitle")}</h2>
        <div className="section-actions">
          <button type="button" className="btn primary" onClick={() => setWizardOpen(true)}>
            + {t("wizard.addButton")}
          </button>
        </div>
      </div>
      <div className="card sd-table-card">
        {sources.length === 0 ? (
          <p className="empty-text">{t("none")}</p>
        ) : (
          <div className="tablewrap">
            <table className="admin-table">
              <thead>
                <tr>
                  <th />
                  <th>{t("col.name")}</th>
                  <th>{t("col.kind")}</th>
                  <th>{t("col.dataArea")}</th>
                  <th>{t("col.status")}</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {sources.map((s) => {
                  const link = linkFor(s);
                  return (
                    <tr key={s.id}>
                      <td>
                        <button type="button" className="source-icon-btn" onClick={() => setOpenSource(s)} title={`${t("settingsCol")}: ${s.name}`}>
                          <SourceIcon kind={s.kind} className="source-icon" />
                        </button>
                      </td>
                      <td>
                        <b className="sd-name">{s.name}</b>
                        <span className="sd-key mono">{s.key}</span>
                      </td>
                      <td>{t(`types.${s.kind}`) ?? (s.kind as SourceKind)}</td>
                      <td>
                        {link ? (
                          <LinkedDataArea
                            compact
                            cubeId={link.cubeId}
                            cubeLabel={link.cubeLabel}
                            refreshing={refreshingKey === s.key}
                            onRefresh={() => refreshArea(s, link)}
                          />
                        ) : (
                          <span className="empty-text">{t("dataAreaNone")}</span>
                        )}
                      </td>
                      <td>
                        <label className="switch" title={s.enabled ? tc("enabled") : tc("disabled")}>
                          <input type="checkbox" checked={s.enabled} onChange={() => toggleEnabled(s)} />
                          <span className="track" />
                        </label>
                      </td>
                      <td className="row-actions">
                        <button type="button" className="btn small" onClick={() => rename(s)}>
                          {t("rename")}
                        </button>
                        <button type="button" className="btn danger small" onClick={() => remove(s)}>
                          {tc("delete")}
                        </button>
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
