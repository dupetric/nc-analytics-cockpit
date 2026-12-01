"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { fmt } from "@/components/format";
import { ROLE_HELP, ROLE_LABEL } from "@/lib/cube/definition";
import type { SourceCubeLink } from "@/lib/cube/source-links";
import {
  DEFAULT_SOURCE_SCHEDULE,
  SOURCE_CUBE_IDS,
  SOURCE_TABS,
  type DataSource,
  type SourceConfig,
  type SourceFetchResult,
  type SourceKind,
  type SourceMapping,
  type SourceTab,
} from "@/lib/source-types";
import { SourceConnectionForm } from "./SourceConnectionForm";
import { ApiAreaChoice, LinkedDataArea, type ApiAreaMode } from "./SourceDataAreaPanel";
import { SourceIcon } from "./SourceIcon";
import { SourceScheduleEditor } from "./SourceScheduleEditor";
import { SourceTestPanel } from "./SourceTestPanel";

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

/** Same rule as the server (src/lib/sources.ts); checked here to point at the field before saving. */
const SOURCE_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

const WHEN = new Intl.DateTimeFormat("de-DE", {
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "Europe/Berlin",
});

function norm(c: Partial<SourceConfig> | undefined): SourceConfig {
  return {
    connection: { auth: { type: "none" }, ...(c?.connection ?? {}) },
    script: c?.script ?? "",
    cube: c?.cube ?? "",
    mapping: Array.isArray(c?.mapping) ? c.mapping : [],
    schedule: c?.schedule ? { ...DEFAULT_SOURCE_SCHEDULE, ...c.schedule } : { ...DEFAULT_SOURCE_SCHEDULE },
  };
}

/** Key suggestion from the host of the connection (api.example.com → api-example-com). */
function keyFromUrl(raw: string): string {
  const host = raw.trim().replace(/^https?:\/\//i, "").split(/[/?#]/)[0].split(":")[0].toLowerCase();
  return host.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 63);
}

/**
 * Settings of one source application, laid out like the eazyBI page of the same
 * name: one page for a new source and for an existing one, with the sections
 * Verbindung (name, key, connection, test), JavaScript, Data Mapping and
 * Zeitplan as tabs, and one save bar at the bottom.
 *
 * Saving a new source creates it; for an API source with "Neuen Cube anlegen"
 * and a cube name, saving also creates the cube and opens its column mapping.
 * If the cube fails after the source was created, the page turns into the
 * settings of the saved source, so saving again only retries the cube.
 * Admin only; every route checks it again.
 */
export function SourceSettings({
  kind,
  source: initialSource,
  linked,
  initialTab = "connection",
}: {
  kind: SourceKind;
  /** The saved source; without it the page creates a new one. */
  source?: DataSource;
  /** The cube this source feeds (API sources only). */
  linked?: SourceCubeLink | null;
  initialTab?: SourceTab;
}) {
  const t = useTranslations("settings.sources");
  const tc = useTranslations("common");
  const wiz = (k: string) => t(`wizard.${k}`);
  const router = useRouter();

  const [source, setSource] = useState<DataSource | undefined>(initialSource);
  const [tab, setTab] = useState<SourceTab>(initialTab);
  const [name, setName] = useState(initialSource?.name ?? "");
  const [key, setKey] = useState(initialSource?.key ?? "");
  const [config, setConfig] = useState<SourceConfig>(norm(initialSource?.config));
  const [lastTest, setLastTest] = useState<SourceFetchResult | null>(null);
  const [apiMode, setApiMode] = useState<ApiAreaMode>("A");
  const [areaName, setAreaName] = useState("");
  const [busy, setBusy] = useState(false);
  // after the first save attempt the missing fields are shown live, so the message goes away once fixed
  const [tried, setTried] = useState(false);
  /** An error from the server (save, cube, import). */
  const [error, setError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [imported, setImported] = useState<string | null>(null);

  const creating = !source;
  const isApi = kind === "api";
  const url = (config.connection?.url ?? config.connection?.baseUrl ?? "").trim();
  const wantsCube = isApi && !linked && apiMode === "A" && areaName.trim().length > 0;
  const tabIdx = SOURCE_TABS.indexOf(tab);
  // an empty key takes the suggestion shown as its placeholder
  const suggestedKey = creating && !key.trim() ? keyFromUrl(url) : "";
  const effectiveKey = key.trim() || suggestedKey;

  const patchConfig = (patch: Partial<SourceConfig>) => setConfig((c) => ({ ...c, ...patch }));
  const setMapping = (i: number, patch: Partial<SourceMapping>) =>
    setConfig((c) => ({ ...c, mapping: (c.mapping ?? []).map((m, j) => (j === i ? { ...m, ...patch } : m)) }));

  /** The first thing that blocks saving, and the tab where it is fixed. */
  function problem(): { tab: SourceTab; text: string } | null {
    if (!name.trim()) return { tab: "connection", text: "Gib der Datenquelle einen Namen." };
    if (creating && !SOURCE_KEY_RE.test(effectiveKey))
      return { tab: "connection", text: "Der Key braucht 1–64 Zeichen aus a–z, 0–9, _ und -, beginnend mit einem Buchstaben oder einer Ziffer." };
    if (!url) return { tab: "connection", text: "Gib die URL der Verbindung an." };
    if (creating && isApi && apiMode === "A" && !areaName.trim()) return { tab: "mapping", text: "Gib dem neuen Cube einen Namen." };
    return null;
  }

  /** Fills the legacy mapping rows from the fields the connection test found (numbers become measures). */
  function adoptMapping() {
    if (!lastTest?.ok || !lastTest.fields) return;
    const sample = lastTest.sample ?? [];
    const rows = lastTest.fields.map((f) => {
      const vals = sample.map((r) => r[f]).filter((v) => v !== "");
      const numeric = vals.length > 0 && vals.every((v) => Number.isFinite(Number(v)));
      return { from: f, to: f, type: numeric ? "measure" : "dims" };
    });
    patchConfig({ mapping: rows });
  }

  async function save() {
    setTried(true);
    setError(null);
    const p = problem();
    if (p) {
      setTab(p.tab);
      return;
    }
    setBusy(true);
    let saved = source;
    try {
      if (!saved) {
        saved = await fetchJson<DataSource>("/api/admin/sources", {
          method: "POST",
          body: JSON.stringify({ key: effectiveKey, name: name.trim(), kind, config, enabled: true }),
        });
        // from here on this page edits the saved source (a failed cube is retried by saving again)
        setSource(saved);
        window.history.replaceState(null, "", `/data/sources/${saved.id}`);
      } else {
        saved = await fetchJson<DataSource>(`/api/admin/sources/${saved.id}`, {
          method: "PATCH",
          body: JSON.stringify({ name: name.trim(), config }),
        });
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
      return;
    }

    if (wantsCube) {
      try {
        const { id } = await fetchJson<{ id: string }>("/api/data/cubes/from-source", {
          method: "POST",
          body: JSON.stringify({ sourceKey: saved.key, label: areaName.trim() }),
        });
        router.push(`/data/${id}`);
      } catch (e) {
        setTab("mapping");
        setError(`Die Datenquelle ist gespeichert, der Cube konnte aber nicht angelegt werden: ${e instanceof Error ? e.message : String(e)} Speichern versucht es erneut.`);
        setBusy(false);
      }
      return;
    }
    router.push(`/data?${creating ? "created" : "saved"}=${encodeURIComponent(saved.key)}`);
  }

  /** Reloads the linked cube from this source (the Import button of the Source Data table). */
  async function runImport() {
    if (!linked) return;
    setError(null);
    setImported(null);
    setImporting(true);
    try {
      const res = await fetchJson<{ rowCount: number; asOf: string }>(`/api/data/cubes/${linked.cubeId}/refresh`, { method: "POST" });
      setImported(t("refreshed", { label: linked.cubeLabel, rows: fmt(res.rowCount), asOf: WHEN.format(new Date(res.asOf)) }));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setImporting(false);
    }
  }

  const message = error ?? (tried ? problem()?.text : null) ?? null;

  /** Target cube plus source field rows: every type except API, and API under "Vorhandenen Cube beliefern". */
  const legacyMapping = (
    <>
      {lastTest?.ok && (lastTest.fields?.length ?? 0) > 0 && (config.mapping ?? []).length === 0 && (
        <div className="adopt-banner">
          <span>{t("wizard.mappingAdoptHint", { fields: lastTest.fields?.length ?? 0 })}</span>
          <button type="button" className="btn small" onClick={adoptMapping}>
            {wiz("mappingAdopt")}
          </button>
        </div>
      )}
      <label className="field-row">
        <span className="field-label">{t("mapping.cube")}</span>
        <select className="field-input" value={config.cube ?? ""} onChange={(e) => patchConfig({ cube: e.target.value })}>
          <option value="">{t("mapping.noCube")}</option>
          {SOURCE_CUBE_IDS.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
        <span className="hint-text">{t("mapping.cubeHint")}</span>
      </label>
      {(config.mapping ?? []).length === 0 ? (
        <p className="empty-text">{t("mapping.empty")}</p>
      ) : (
        <>
          {/* the same transposed table as the column mapping of a cube (MappingEditor, .dm-map):
              one column per source field, the properties as rows */}
          <div className="dm-legend">
            {(["dimension", "measure"] as const).map((r) => (
              <span key={r} title={ROLE_HELP[r]}>
                <i className={`dm-dot ${r}`} />
                <b>{ROLE_LABEL[r]}</b> {ROLE_HELP[r]}
              </span>
            ))}
          </div>
          <div className="tablewrap">
            <table className="dm-map">
              <tbody>
                <tr>
                  <th scope="row">Feldname:</th>
                  {(config.mapping ?? []).map((m, i) => (
                    <td key={i}>
                      <input className="dm-input mono" aria-label={`${t("mapping.from")} ${i + 1}`} value={m.from} onChange={(e) => setMapping(i, { from: e.target.value })} />
                    </td>
                  ))}
                </tr>
                <tr>
                  <th scope="row">Datentyp:</th>
                  {(config.mapping ?? []).map((m, i) => (
                    <td key={i}>
                      <span className="dm-type" title="Wird aus der Rolle abgeleitet.">
                        {m.type === "measure" ? "Zahl" : "Zeichenkette"}
                      </span>
                    </td>
                  ))}
                </tr>
                <tr>
                  <th scope="row">Dimension:</th>
                  {(config.mapping ?? []).map((m, i) => (
                    <td key={i}>
                      <span className="dm-role">
                        <i className={`dm-dot ${m.type === "measure" ? "measure" : "dimension"}`} />
                        <select className="dm-input" aria-label={`Rolle von ${m.from || `Feld ${i + 1}`}`} value={m.type === "measure" ? "measure" : "dims"} onChange={(e) => setMapping(i, { type: e.target.value })}>
                          <option value="measure">(Kennzahl)</option>
                          <option value="dims">Dimension</option>
                        </select>
                      </span>
                    </td>
                  ))}
                </tr>
                <tr>
                  <th scope="row">Level oder Kennzahl:</th>
                  {(config.mapping ?? []).map((m, i) => (
                    <td key={i}>
                      <input className="dm-input" aria-label={`${t("mapping.to")} ${i + 1}`} value={m.to} onChange={(e) => setMapping(i, { to: e.target.value })} />
                    </td>
                  ))}
                </tr>
                <tr>
                  <th scope="row" aria-label="Aktionen" />
                  {(config.mapping ?? []).map((m, i) => (
                    <td key={i}>
                      <button type="button" className="btn small danger" onClick={() => patchConfig({ mapping: (config.mapping ?? []).filter((_, j) => j !== i) })}>
                        {tc("remove")}
                      </button>
                    </td>
                  ))}
                </tr>
              </tbody>
            </table>
          </div>
        </>
      )}
      <button type="button" className="btn small src-add" onClick={() => patchConfig({ mapping: [...(config.mapping ?? []), { from: "", to: "", type: "dims" }] })}>
        Feld hinzufügen
      </button>
    </>
  );

  return (
    <div className="src-settings">
      <div className="tabs" role="tablist" aria-label="Einstellungen der Datenquelle">
        {SOURCE_TABS.map((s) => (
          <button key={s} type="button" role="tab" aria-selected={tab === s} onClick={() => setTab(s)}>
            {wiz(`steps.${s}`)}
          </button>
        ))}
      </div>

      <div className="card src-card" role="tabpanel">
        {tab === "connection" && (
          <>
            <section className="src-block">
              <h2>Allgemein</h2>
              <div className="src-kind">
                <span className="sd-app-icon">
                  <SourceIcon kind={kind} />
                </span>
                <span className="src-kind-text">
                  <span className="field-label">{t("type")}</span>
                  <b>{t(`types.${kind}`)}</b>
                </span>
                {creating && (
                  <Link className="src-kind-change" href="/data/sources/new">
                    Typ ändern
                  </Link>
                )}
              </div>
              <div className="conn-grid">
                <label className="field-row">
                  <span className="field-label">{t("col.name")}</span>
                  <input className="field-input" value={name} placeholder={t(`types.${kind}`)} onChange={(e) => setName(e.target.value)} />
                  <span className="hint-text">So erscheint die Quelle in der Liste.</span>
                </label>
                <label className="field-row">
                  <span className="field-label">{t("col.key")}</span>
                  <input
                    className="field-input mono"
                    value={key}
                    placeholder={suggestedKey || kind}
                    disabled={!creating}
                    onChange={(e) => setKey(e.target.value.replace(/\s/g, "").toLowerCase())}
                  />
                  {creating ? (
                    suggestedKey ? (
                      <span className="hint-text">Leer lassen übernimmt den Vorschlag aus der URL. Lässt sich später nicht mehr ändern.</span>
                    ) : (
                      <span className="hint-text">Eindeutige Kennung aus a–z, 0–9, _ und -. Lässt sich später nicht mehr ändern.</span>
                    )
                  ) : (
                    <span className="hint-text">Der Key lässt sich nach dem Anlegen nicht mehr ändern.</span>
                  )}
                </label>
              </div>
            </section>
            <section className="src-block">
              <h2>{wiz("connectionTitle")}</h2>
              <SourceConnectionForm kind={kind} value={config.connection ?? {}} onChange={(connection) => patchConfig({ connection })} />
              <SourceTestPanel connection={config.connection ?? {}} onResult={setLastTest} />
            </section>
          </>
        )}

        {tab === "script" && (
          <section className="src-block">
            <h2>{wiz("scriptTitle")}</h2>
            <label className="field-row">
              <span className="field-label">{t("script.label")}</span>
              <textarea className="field-input mono src-script" rows={10} value={config.script ?? ""} onChange={(e) => patchConfig({ script: e.target.value })} />
              <span className="hint-text">{t("script.hint")}</span>
            </label>
          </section>
        )}

        {tab === "mapping" && (
          <section className="src-block">
            <h2>{wiz("mappingTitle")}</h2>
            {isApi && linked ? (
              <>
                <LinkedDataArea cubeId={linked.cubeId} cubeLabel={linked.cubeLabel} refreshing={importing} onRefresh={runImport} />
                {imported && (
                  <p className="success-text" role="status">
                    {imported}
                  </p>
                )}
                {/* the source already feeds a cube: its columns are mapped in the cube, not here */}
                <p className="hint-text">Die Spalten dieser Quelle ordnest du im Cube zu – ein Klick auf den Namen öffnet das Mapping.</p>
              </>
            ) : isApi ? (
              <>
                <ApiAreaChoice mode={apiMode} onMode={setApiMode} areaName={areaName} onAreaName={setAreaName} />
                {!creating && apiMode === "A" && <p className="hint-text">Ohne Namen speichert „Speichern“ nur die Einstellungen und legt keinen Cube an.</p>}
                {apiMode === "B" && legacyMapping}
              </>
            ) : (
              legacyMapping
            )}
          </section>
        )}

        {tab === "schedule" && (
          <section className="src-block">
            <h2>{wiz("scheduleTitle")}</h2>
            <p className="hint-text">{wiz("scheduleHint")}</p>
            <SourceScheduleEditor value={config.schedule ?? { ...DEFAULT_SOURCE_SCHEDULE }} onChange={(schedule) => patchConfig({ schedule })} />
          </section>
        )}
      </div>

      <div className="dm-savebar src-savebar">
        <span className={message ? "err" : undefined} role={message ? "alert" : undefined}>
          {message ?? (wantsCube ? `Beim Speichern wird zusätzlich der Cube „${areaName.trim()}“ angelegt.` : "")}
        </span>
        <Link className="btn quiet" href="/data">
          Abbrechen
        </Link>
        {creating && tabIdx < SOURCE_TABS.length - 1 && (
          <button type="button" className="btn" onClick={() => setTab(SOURCE_TABS[tabIdx + 1])}>
            {t("dialog.next")}
          </button>
        )}
        <button type="button" className="btn primary" disabled={busy} onClick={() => void save()}>
          {busy ? (creating ? wiz("creating") : "Wird gespeichert …") : creating ? wiz("create") : t("dialog.save")}
        </button>
      </div>
    </div>
  );
}
