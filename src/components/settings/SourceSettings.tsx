"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { MappingEditor } from "@/components/data/MappingEditor";
import type { MappingData } from "@/lib/cube/mapping-data";
import type { SourceCubeLink } from "@/lib/cube/source-links";
import {
  DEFAULT_SOURCE_SCHEDULE,
  isCubeFeedableSourceKind,
  SCHEMA_DRIFT_POLICIES,
  SOURCE_CUBE_IDS,
  SOURCE_TABS,
  type DataSource,
  type SchemaDriftPolicy,
  type SourceConfig,
  type SourceFetchResult,
  type SourceKind,
  type SourceMapping,
  type SourceTab,
} from "@/lib/source-types";
import { SourceConnectionForm } from "./SourceConnectionForm";
import { CubePicker, type CubeOption } from "./CubePicker";
import { SourceIcon } from "./SourceIcon";
import { SourceScheduleEditor } from "./SourceScheduleEditor";
import { SourceTestPanel } from "./SourceTestPanel";

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    headers: { "Content-Type": "application/json" },
    ...init,
  });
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

function norm(c: Partial<SourceConfig> | undefined, kind: SourceKind): SourceConfig {
  return {
    connection: {
      auth: { type: kind === "jira" ? "basic" : "none" },
      ...(c?.connection ?? {}),
      ...(kind === "csv" ? { format: "csv" as const, csv: { delimiter: ",", quote: '"', header: true, ...(c?.connection?.csv ?? {}) } } : {}),
      ...(kind === "excel" ? { excel: { header: true, ...(c?.connection?.excel ?? {}) } } : {}),
      ...(kind === "jira" ? { jira: { apiVersion: "3" as const, ...(c?.connection?.jira ?? {}) } } : {}),
      ...(kind === "mcp"
        ? { mcp: { prompt: "", refreshMode: "recipe" as const, ...(c?.connection?.mcp ?? {}) } }
        : {}),
      ...(kind === "db"
        ? {
            db: {
              dialect: "postgres" as const,
              host: "",
              database: "",
              ssl: false,
              sql: "",
              ...(c?.connection?.db ?? {}),
            },
          }
        : {}),
    },
    script: c?.script ?? "",
    cube: c?.cube ?? "",
    mapping: Array.isArray(c?.mapping) ? c.mapping : [],
    schedule: c?.schedule
      ? { ...DEFAULT_SOURCE_SCHEDULE, ...c.schedule }
      : { ...DEFAULT_SOURCE_SCHEDULE },
    schemaPolicy: c?.schemaPolicy ?? "evolve",
  };
}

/** Key suggestion from the host of the connection (api.example.com → api-example-com). */
function keyFromUrl(raw: string): string {
  const host = raw
    .trim()
    .replace(/^https?:\/\//i, "")
    .split(/[/?#]/)[0]
    .split(":")[0]
    .toLowerCase();
  return host
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63);
}

/**
 * Settings of one source application, laid out like the eazyBI page of the same
 * name: one page for a new source and for an existing one, with the sections
 * Verbindung (name, key, connection, test), JavaScript, Data Mapping and
 * Zeitplan as tabs, and one save bar at the bottom.
 *
 * The Data Mapping tab of an API source starts with "Cube:" (`CubePicker`):
 * pick an existing cube or type the name of a new one. Saving creates the new
 * cube (`/api/data/cubes/from-source`) or makes the picked cube one fed by this
 * source (`/api/data/cubes/{id}/source`), then shows its column mapping in the
 * tab (`MappingEditor`, with its own save row).
 * If the cube fails after the source was created, the page turns into the
 * settings of the saved source, so saving again only retries the cube.
 * Admin only; every route checks it again.
 */
export function SourceSettings({
  kind,
  source: initialSource,
  linked,
  mapping,
  cubes = [],
  initialTab = "connection",
}: {
  kind: SourceKind;
  /** The saved source; without it the page creates a new one. */
  source?: DataSource;
  /** The cube this source feeds (API sources only). */
  linked?: SourceCubeLink | null;
  /** The column mapping of the linked cube, shown in the Data Mapping tab. */
  mapping?: MappingData | null;
  /** The cubes the picker offers (API sources only). */
  cubes?: CubeOption[];
  initialTab?: SourceTab;
}) {
  const t = useTranslations("settings.sources");
  const tc = useTranslations("common");
  const wiz = (k: string) => t(`wizard.${k}`);
  const kindLabel = t.has(`types.${kind}`) ? t(`types.${kind}`) : kind === "db" ? "SQL-Datenbank" : kind;
  const router = useRouter();

  const [source, setSource] = useState<DataSource | undefined>(initialSource);
  const [tab, setTab] = useState<SourceTab>(initialTab);
  const [name, setName] = useState(initialSource?.name ?? "");
  const [key, setKey] = useState(initialSource?.key ?? "");
  const [config, setConfig] = useState<SourceConfig>(
    norm(initialSource?.config, kind),
  );
  const [lastTest, setLastTest] = useState<SourceFetchResult | null>(null);
  // the cube picker: its text and the existing cube it names (null = a new cube of that name)
  const [cubeText, setCubeText] = useState(linked?.cubeLabel ?? "");
  const [cubeId, setCubeId] = useState<string | null>(linked?.cubeId ?? null);
  const [busy, setBusy] = useState(false);
  // after the first save attempt the missing fields are shown live, so the message goes away once fixed
  const [tried, setTried] = useState(false);
  /** An error from the server (save, cube, import). */
  const [error, setError] = useState<string | null>(null);
  // the stored name and settings, to tell whether the source itself has unsaved changes
  const initialState = useMemo(
    () =>
      JSON.stringify({
        name: initialSource?.name ?? "",
        config: norm(initialSource?.config, kind),
      }),
    [initialSource, kind],
  );

  const creating = !source;
  const isApi = isCubeFeedableSourceKind(kind);
  const url = (
    config.connection?.url ??
    config.connection?.baseUrl ??
    ""
  ).trim();
  /** What saving does with the cube picker: nothing, create a new cube, or connect an existing one. */
  const cubePlan: { create: string } | { link: string; label: string } | null =
    !isApi || !cubeText.trim() || (cubeId !== null && cubeId === linked?.cubeId)
      ? null
      : cubeId !== null
        ? { link: cubeId, label: cubeText.trim() }
        : { create: cubeText.trim() };
  const wantsCube = cubePlan !== null;
  const tabIdx = SOURCE_TABS.indexOf(tab);
  // an empty key takes the suggestion shown as its placeholder
  const suggestedKey =
    creating && !key.trim()
      ? kind === "sql"
        ? `sql_${name
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "_")
            .replace(/^_+|_+$/g, "")
            .slice(0, 56)}`.replace(/^sql_$/, "")
        : kind === "db"
          ? (() => {
              const h = (config.connection?.db?.host ?? "")
                .trim()
                .toLowerCase()
                .replace(/[^a-z0-9]+/g, "-")
                .replace(/^-+|-+$/g, "");
              const d = (config.connection?.db?.database ?? "")
                .trim()
                .toLowerCase()
                .replace(/[^a-z0-9]+/g, "-")
                .replace(/^-+|-+$/g, "");
              return [h, d].filter(Boolean).join("-").slice(0, 63);
            })()
          : keyFromUrl(url)
      : "";
  const effectiveKey = key.trim() || suggestedKey;

  const patchConfig = (patch: Partial<SourceConfig>) =>
    setConfig((c) => ({ ...c, ...patch }));
  const setMapping = (i: number, patch: Partial<SourceMapping>) =>
    setConfig((c) => ({
      ...c,
      mapping: (c.mapping ?? []).map((m, j) =>
        j === i ? { ...m, ...patch } : m,
      ),
    }));

  /** The first thing that blocks saving, and the tab where it is fixed. */
  function problem(): { tab: SourceTab; text: string } | null {
    if (!name.trim())
      return { tab: "connection", text: "Gib der Datenquelle einen Namen." };
    if (creating && !SOURCE_KEY_RE.test(effectiveKey))
      return {
        tab: "connection",
        text: "Der Key braucht 1–64 Zeichen aus a–z, 0–9, _ und -, beginnend mit einem Buchstaben oder einer Ziffer.",
      };
    if (kind === "sql") {
      if (!(config.connection?.sql ?? "").trim())
        return {
          tab: "connection",
          text: "Gib eine ClickHouse SELECT-Abfrage für das SQL-Dataset an.",
        };
      return null;
    }
    if (kind === "db") {
      const db = config.connection?.db;
      if (!(db?.host ?? "").trim()) {
        return { tab: "connection", text: "Gib den Host der Datenbankverbindung an." };
      }
      if (!(db?.database ?? "").trim()) {
        return { tab: "connection", text: "Gib den Namen der Zieldatenbank an." };
      }
      if (db?.port !== undefined && (!Number.isInteger(db.port) || db.port < 1 || db.port > 65535)) {
        return { tab: "connection", text: "Der Port muss zwischen 1 und 65535 liegen." };
      }
      if (!(db?.sql ?? "").trim()) {
        return { tab: "connection", text: "Gib eine lesende SELECT- oder WITH-Abfrage an." };
      }
      return null;
    }
    if (!url)
      return { tab: "connection", text: "Gib die URL der Verbindung an." };
    if (kind === "mcp" && !(config.connection?.mcp?.prompt ?? "").trim())
      return {
        tab: "connection",
        text: "Gib einen Abruf-Prompt an, der beschreibt, welche Daten vom MCP-Server gezogen werden sollen.",
      };
    return null;
  }

  /** Fills the legacy mapping rows from the fields the connection test found (numbers become measures). */
  function adoptMapping() {
    if (!lastTest?.ok || !lastTest.fields) return;
    const sample = lastTest.sample ?? [];
    const rows = lastTest.fields.map((f) => {
      const vals = sample.map((r) => r[f]).filter((v) => v !== "");
      const numeric =
        vals.length > 0 && vals.every((v) => Number.isFinite(Number(v)));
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
          body: JSON.stringify({
            key: effectiveKey,
            name: name.trim(),
            kind,
            config,
            enabled: true,
          }),
        });
        // from here on this page edits the saved source (a failed cube is retried by saving again)
        setSource(saved);
        window.history.replaceState(null, "", `/data/sources/${saved.id}`);
      } else {
        saved = await fetchJson<DataSource>(`/api/admin/sources/${saved.id}`, {
          method: "PATCH",
          body: JSON.stringify({ name: name.trim(), config }),
        });
        setSource(saved);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
      return;
    }

    if (cubePlan) {
      try {
        if ("create" in cubePlan) {
          await fetchJson<{ id: string }>("/api/data/cubes/from-source", {
            method: "POST",
            body: JSON.stringify({
              sourceKey: saved.key,
              label: cubePlan.create,
            }),
          });
        } else {
          await fetchJson<{ ok: true; removed: string[] }>(
            `/api/data/cubes/${encodeURIComponent(cubePlan.link)}/source`,
            {
              method: "POST",
              body: JSON.stringify({ sourceKey: saved.key }),
            },
          );
        }
        router.push(`/data/sources/${saved.id}?tab=mapping`);
        router.refresh();
      } catch (e) {
        setTab("mapping");
        const what = "create" in cubePlan ? "angelegt" : "verbunden";
        setError(
          `Die Datenquelle ist gespeichert, der Cube konnte aber nicht ${what} werden: ${e instanceof Error ? e.message : String(e)} Speichern versucht es erneut.`,
        );
        setBusy(false);
      }
      return;
    }
    router.push(
      `/data?${creating ? "created" : "saved"}=${encodeURIComponent(saved.key)}`,
    );
  }

  const message = error ?? (tried ? problem()?.text : null) ?? null;
  const sourceDirty =
    creating || wantsCube || JSON.stringify({ name, config }) !== initialState;
  // the mapping of the linked cube has its own save row; the source's bar only shows when the source changed
  const showSaveBar =
    !(tab === "mapping" && isApi && linked && mapping) ||
    sourceDirty ||
    !!message;

  /** Target cube plus source field rows: every type except API. */
  const legacyMapping = (
    <>
      {lastTest?.ok &&
        (lastTest.fields?.length ?? 0) > 0 &&
        (config.mapping ?? []).length === 0 && (
          <div className="adopt-banner">
            <span>
              {t("wizard.mappingAdoptHint", {
                fields: lastTest.fields?.length ?? 0,
              })}
            </span>
            <button type="button" className="btn small" onClick={adoptMapping}>
              {wiz("mappingAdopt")}
            </button>
          </div>
        )}
      <label className="field-row">
        <span className="field-label">{t("mapping.cube")}</span>
        <select
          className="field-input"
          value={config.cube ?? ""}
          onChange={(e) => patchConfig({ cube: e.target.value })}
        >
          <option value="">{t("mapping.noCube")}</option>
          {SOURCE_CUBE_IDS.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
      </label>
      {(config.mapping ?? []).length === 0 ? (
        <p className="empty-text">{t("mapping.empty")}</p>
      ) : (
        <>
          <div className="table-card">
            {/* rotated like the cube mapping (MappingEditor): one column per field, the properties as rows */}
            <table className="dm-table">
              <thead>
                <tr>
                  <th scope="col" className="dm-corner">
                    Feld
                  </th>
                  {(config.mapping ?? []).map((m, i) => (
                    <th key={i} scope="col">
                      <span className="dm-col-head">
                        <input
                          className="dm-input mono"
                          aria-label={`${t("mapping.from")} ${i + 1}`}
                          value={m.from}
                          onChange={(e) =>
                            setMapping(i, { from: e.target.value })
                          }
                        />
                        <button
                          type="button"
                          className="dm-icon-btn"
                          title={tc("remove")}
                          aria-label={`${tc("remove")}: ${m.from || `Feld ${i + 1}`}`}
                          onClick={() =>
                            patchConfig({
                              mapping: (config.mapping ?? []).filter(
                                (_, j) => j !== i,
                              ),
                            })
                          }
                        >
                          ×
                        </button>
                      </span>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                <tr>
                  <th scope="row">Datentyp</th>
                  {(config.mapping ?? []).map((m, i) => (
                    <td key={i} className="dm-type">
                      {m.type === "measure" ? "Zahl" : "Text"}
                    </td>
                  ))}
                </tr>
                <tr>
                  <th scope="row">Rolle</th>
                  {(config.mapping ?? []).map((m, i) => (
                    <td key={i} className="dm-role-cell">
                      <span className="dm-role">
                        <i
                          className={`dm-dot ${m.type === "measure" ? "measure" : "dimension"}`}
                          aria-hidden="true"
                        />
                        <select
                          className="dm-input"
                          aria-label={`Rolle von ${m.from || `Feld ${i + 1}`}`}
                          value={m.type === "measure" ? "measure" : "dims"}
                          onChange={(e) =>
                            setMapping(i, { type: e.target.value })
                          }
                        >
                          <option value="dims">Dimension</option>
                          <option value="measure">Kennzahl</option>
                        </select>
                      </span>
                    </td>
                  ))}
                </tr>
                <tr>
                  <th scope="row">Name</th>
                  {(config.mapping ?? []).map((m, i) => (
                    <td key={i} className="dm-name">
                      <input
                        className="dm-input"
                        aria-label={`${t("mapping.to")} ${i + 1}`}
                        value={m.to}
                        onChange={(e) => setMapping(i, { to: e.target.value })}
                      />
                    </td>
                  ))}
                </tr>
              </tbody>
            </table>
          </div>
        </>
      )}
      <button
        type="button"
        className="btn small src-add"
        onClick={() =>
          patchConfig({
            mapping: [
              ...(config.mapping ?? []),
              { from: "", to: "", type: "dims" },
            ],
          })
        }
      >
        Feld hinzufügen
      </button>
    </>
  );

  return (
    <div className="src-settings">
      <div
        className="tabs"
        role="tablist"
        aria-label="Einstellungen der Datenquelle"
      >
        {SOURCE_TABS.map((s) => (
          <button
            key={s}
            type="button"
            role="tab"
            aria-selected={tab === s}
            onClick={() => setTab(s)}
          >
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
                  <b>{kindLabel}</b>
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
                  <input
                    className="field-input"
                    value={name}
                    placeholder={kindLabel}
                    onChange={(e) => setName(e.target.value)}
                  />
                  <span className="hint-text">
                    So erscheint die Quelle in der Liste.
                  </span>
                </label>
                <label className="field-row">
                  <span className="field-label">{t("col.key")}</span>
                  <input
                    className="field-input mono"
                    value={key}
                    placeholder={suggestedKey || kind}
                    disabled={!creating}
                    onChange={(e) =>
                      setKey(e.target.value.replace(/\s/g, "").toLowerCase())
                    }
                  />
                  {creating ? (
                    suggestedKey ? (
                      <span className="hint-text">
                        Leer lassen übernimmt den Vorschlag aus der URL. Lässt
                        sich später nicht mehr ändern.
                      </span>
                    ) : (
                      <span className="hint-text">
                        Eindeutige Kennung aus a–z, 0–9, _ und -. Lässt sich
                        später nicht mehr ändern.
                      </span>
                    )
                  ) : (
                    <span className="hint-text">
                      Der Key lässt sich nach dem Anlegen nicht mehr ändern.
                    </span>
                  )}
                </label>
              </div>
            </section>
            <section className="src-block">
              <h2>{wiz("connectionTitle")}</h2>
              <SourceConnectionForm
                kind={kind}
                sourceId={source?.id}
                value={config.connection ?? {}}
                onChange={(connection) => patchConfig({ connection })}
              />
              <SourceTestPanel
                kind={kind}
                sourceId={source?.id}
                connection={config.connection ?? {}}
                onResult={setLastTest}
                onRecipe={(recipe) =>
                  patchConfig({
                    connection: {
                      ...(config.connection ?? {}),
                      mcp: {
                        prompt: "",
                        refreshMode: "recipe",
                        ...(config.connection?.mcp ?? {}),
                        recipe,
                      },
                    },
                  })
                }
              />
            </section>
          </>
        )}

        {tab === "script" && (
          <section className="src-block">
            <h2>{wiz("scriptTitle")}</h2>
            <label className="field-row">
              <span className="field-label">{t("script.label")}</span>
              <textarea
                className="field-input mono src-script"
                rows={10}
                value={config.script ?? ""}
                onChange={(e) => patchConfig({ script: e.target.value })}
              />
              <span className="hint-text">{t("script.hint")}</span>
            </label>
          </section>
        )}

        {tab === "mapping" && isApi && (
          <section className="src-block">
            <CubePicker
              options={cubes}
              text={cubeText}
              restore={
                linked
                  ? { text: linked.cubeLabel, id: linked.cubeId }
                  : undefined
              }
              onChange={(text, id) => {
                setCubeText(text);
                setCubeId(id);
              }}
            />
            {linked && !cubePlan ? (
              mapping ? (
                <MappingEditor
                  key={linked.cubeId}
                  initial={mapping.definition}
                  source={mapping.source}
                  preview={mapping.preview}
                  readOnly={mapping.readOnly}
                  builtin={mapping.builtin}
                  embedded={{
                    afterDelete: `/data/sources/${source?.id}?tab=mapping`,
                  }}
                />
              ) : (
                <p className="error-text" role="alert">
                  Das Mapping des Cubes „{linked.cubeLabel}“ konnte nicht
                  geladen werden.
                </p>
              )
            ) : null}
          </section>
        )}

        {tab === "mapping" && !isApi && (
          <section className="src-block">
            <h2>{wiz("mappingTitle")}</h2>
            {legacyMapping}
          </section>
        )}

        {tab === "schedule" && (
          <section className="src-block">
            <h2>{wiz("scheduleTitle")}</h2>
            <p className="hint-text">{wiz("scheduleHint")}</p>
            <SourceScheduleEditor
              value={config.schedule ?? { ...DEFAULT_SOURCE_SCHEDULE }}
              onChange={(schedule) => patchConfig({ schedule })}
            />
            <div style={{ marginTop: 24, paddingTop: 18, borderTop: "1px solid var(--line)" }}>
              <h3 style={{ margin: "0 0 6px", fontSize: 15, fontWeight: 600 }}>{t("schemaPolicy.title")}</h3>
              <p className="hint-text" style={{ marginBottom: 12 }}>{t("schemaPolicy.hint")}</p>
              <div className="schedule-modes">
                {SCHEMA_DRIFT_POLICIES.map((pol: SchemaDriftPolicy) => {
                  const active = (config.schemaPolicy ?? "evolve") === pol;
                  return (
                    <label key={pol} className={`schedule-mode${active ? " on" : ""}`}>
                      <input
                        type="radio"
                        name="source-schema-policy"
                        value={pol}
                        checked={active}
                        onChange={() => patchConfig({ schemaPolicy: pol })}
                      />
                      <span>{t(`schemaPolicy.modes.${pol}`)}</span>
                    </label>
                  );
                })}
              </div>
              <p className="hint-text" style={{ marginTop: 8 }}>
                {t(`schemaPolicy.descriptions.${config.schemaPolicy ?? "evolve"}`)}
              </p>
            </div>
          </section>
        )}
      </div>

      {showSaveBar && (
        <div className="dm-savebar src-savebar">
          <span
            className={message ? "err" : undefined}
            role={message ? "alert" : undefined}
          >
            {message ??
              (cubePlan
                ? "create" in cubePlan
                  ? `Beim Speichern wird der Cube „${cubePlan.create}“ angelegt und mit dieser Quelle beliefert.`
                  : `Beim Speichern wird der Cube „${cubePlan.label}“ mit dieser Quelle beliefert${linked ? ` (statt „${linked.cubeLabel}“)` : ""}.`
                : "")}
          </span>
          <Link className="btn quiet" href="/data">
            Abbrechen
          </Link>
          {creating && tabIdx < SOURCE_TABS.length - 1 && (
            <button
              type="button"
              className="btn"
              onClick={() => setTab(SOURCE_TABS[tabIdx + 1])}
            >
              {t("dialog.next")}
            </button>
          )}
          <button
            type="button"
            className="btn primary"
            disabled={busy}
            onClick={() => void save()}
          >
            {busy
              ? creating
                ? wiz("creating")
                : "Wird gespeichert …"
              : creating
                ? wiz("create")
                : t("dialog.save")}
          </button>
        </div>
      )}
    </div>
  );
}
