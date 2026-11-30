"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { SourceConnectionForm } from "./SourceConnectionForm";
import { SourceIcon } from "./SourceIcon";
import { SourceScheduleEditor } from "./SourceScheduleEditor";
import { SourceTestPanel } from "./SourceTestPanel";
import { ApiAreaChoice, LinkedDataArea, type ApiAreaMode } from "./SourceDataAreaPanel";
import { SOURCE_CUBE_IDS, DEFAULT_SOURCE_SCHEDULE, type DataSource, type SourceConfig, type SourceMapping } from "@/lib/source-types";

async function patchSource<T>(id: number, body: unknown): Promise<T> {
  const res = await fetch(`/api/admin/sources/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const b = await res.json();
      msg = typeof b?.error === "string" ? b.error : msg;
    } catch {
      /* ignore */
    }
    throw new Error(msg);
  }
  return (await res.json()) as T;
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { headers: { "Content-Type": "application/json" }, ...init });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const b = await res.json();
      msg = typeof b?.error === "string" ? b.error : msg;
    } catch {
      /* ignore */
    }
    throw new Error(msg);
  }
  return res.status === 204 ? (undefined as T) : ((await res.json()) as T);
}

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

function norm(s: Partial<SourceConfig>): SourceConfig {
  return {
    connection: { ...(s.connection ?? {}) },
    script: s.script ?? "",
    cube: s.cube ?? "",
    mapping: Array.isArray(s.mapping) ? s.mapping : [],
    schedule: s.schedule ? { ...DEFAULT_SOURCE_SCHEDULE, ...s.schedule } : { ...DEFAULT_SOURCE_SCHEDULE },
  };
}

function emptyMappingRow(): SourceMapping {
  return { from: "", to: "", type: "" };
}

export function SourceDialog({
  source,
  onClose,
  onSaved,
  linked,
  onAreaCreated,
  initialStep = 1,
}: {
  source: DataSource;
  onClose: () => void;
  onSaved?: (s: DataSource) => void;
  /** Verknüpfter Cube (GET /api/data/cubes/links, A3), falls vorhanden. */
  linked?: { cubeId: string; cubeLabel: string } | null;
  /** Wird aufgerufen, wenn aus dieser Quelle ein Cube angelegt wurde (Liste aktualisieren). */
  onAreaCreated?: (cubeId: string, cubeLabel: string) => void;
  /** Schritt beim Öffnen: 3 (Data Mapping), wenn "Import" eine Quelle ohne Cube trifft. */
  initialStep?: 1 | 2 | 3;
}) {
  const t = useTranslations("settings.sources");
  const tc = useTranslations("common");
  const router = useRouter();
  const [step, setStep] = useState<1 | 2 | 3>(initialStep);
  const [draft, setDraft] = useState<SourceConfig>(norm(source.config));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  /* API-Cube-Flow (nur kind === "api"): */
  const [apiMode, setApiMode] = useState<ApiAreaMode>("A");
  const [apiAreaName, setApiAreaName] = useState("");
  const [areaBusy, setAreaBusy] = useState(false);
  const [areaFlash, setAreaFlash] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshFlash, setRefreshFlash] = useState<string | null>(null);
  const navTimer = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (navTimer.current !== null) window.clearTimeout(navTimer.current);
    };
  }, []);

  const setMapping = (i: number, patch: Partial<SourceMapping>) =>
    setDraft((d) => ({ ...d, mapping: (d.mapping ?? []).map((m, j) => (j === i ? { ...m, ...patch } : m)) }));

  async function save() {
    setError(null);
    setBusy(true);
    try {
      const saved = await patchSource<DataSource>(source.id, { config: draft });
      onSaved?.(saved);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  function areaNameValid(): boolean {
    const n = apiAreaName.trim();
    return n.length >= 1 && n.length <= 80;
  }

  /** A1 (Dialog-Variante): Quelle existiert bereits – nur der Cube wird angelegt. */
  async function createArea() {
    if (!areaNameValid()) return;
    setError(null);
    setAreaFlash(null);
    setAreaBusy(true);
    try {
      const { id } = await fetchJson<{ id: string }>("/api/data/cubes/from-source", {
        method: "POST",
        body: JSON.stringify({ sourceKey: source.key, label: apiAreaName.trim() }),
      });
      setAreaFlash(t("dialog.areaCreated", { label: apiAreaName.trim() }));
      onAreaCreated?.(id, apiAreaName.trim());
      /* Flash kurz zeigen, dann zum Cube navigieren. */
      navTimer.current = window.setTimeout(() => router.push(`/data/${id}`), 1200);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setAreaBusy(false);
    }
  }

  /** A2: verknüpften Cube neu laden. */
  async function refreshArea() {
    if (!linked) return;
    setError(null);
    setRefreshFlash(null);
    setRefreshing(true);
    try {
      const res = await fetchJson<RefreshResult>(`/api/data/cubes/${linked.cubeId}/refresh`, { method: "POST" });
      setRefreshFlash(t("refreshed", { label: linked.cubeLabel, rows: res.rowCount, asOf: WHEN.format(new Date(res.asOf)) }));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRefreshing(false);
    }
  }

  /** Legacy-Mapping-Block (Ziel-Cube + from/to-Zeilen) – für alle Typen, bei
      API nur unter Option (B). */
  const legacyMapping = (
    <>
      <label className="field-row">
        <span className="field-label">{t("mapping.cube")}</span>
        <select className="field-input" value={draft.cube ?? ""} onChange={(e) => setDraft((d) => ({ ...d, cube: e.target.value }))}>
          <option value="">{t("mapping.noCube")}</option>
          {SOURCE_CUBE_IDS.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
      </label>
      <p className="hint-text">{t("mapping.cubeHint")}</p>
      <div className="tablewrap">
        <table className="admin-table">
          <thead>
            <tr>
              <th>{t("mapping.from")}</th>
              <th>{t("mapping.to")}</th>
              <th>{t("mapping.type")}</th>
              <th className="row-actions" />
            </tr>
          </thead>
          <tbody>
            {(draft.mapping ?? []).map((m, i) => (
              <tr key={i}>
                <td>
                  <input className="field-input" value={m.from} onChange={(e) => setMapping(i, { from: e.target.value })} />
                </td>
                <td>
                  <input className="field-input" value={m.to} onChange={(e) => setMapping(i, { to: e.target.value })} />
                </td>
                <td>
                  <input className="field-input" value={m.type ?? ""} onChange={(e) => setMapping(i, { type: e.target.value })} />
                </td>
                <td className="row-actions">
                  <button type="button" className="btn danger small" onClick={() => setDraft((d) => ({ ...d, mapping: (d.mapping ?? []).filter((_, j) => j !== i) }))}>
                    {tc("remove")}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {(draft.mapping ?? []).length === 0 && <p className="empty-text">{t("mapping.empty")}</p>}
      <div style={{ marginTop: 8 }}>
        <button type="button" className="btn small" onClick={() => setDraft((d) => ({ ...d, mapping: [...(d.mapping ?? []), emptyMappingRow()] }))}>
          {t("mapping.add")}
        </button>
      </div>
    </>
  );

  const scheduleBlock = (
    <div className="schedule-sep">
      <h4 className="schedule-title">{t("schedule.title")}</h4>
      <SourceScheduleEditor
        value={draft.schedule ?? { ...DEFAULT_SOURCE_SCHEDULE }}
        onChange={(schedule) => setDraft((d) => ({ ...d, schedule }))}
      />
    </div>
  );

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-modal="true" aria-label={t("dialog.title", { name: source.name })}>
        <div className="modal-head">
          <span className="source-icon-btn">
            <SourceIcon kind={source.kind} className="source-icon" />
          </span>
          <h3>{t("dialog.title", { name: source.name })}</h3>
          <button type="button" className="icon-close" onClick={onClose} aria-label={t("dialog.close")}>
            ✕
          </button>
        </div>

        <div className="modal-steps">
          {([1, 2, 3] as const).map((s) => (
            <button key={s} type="button" className={`step${step === s ? " active" : ""}`} onClick={() => setStep(s)}>
              {t(`dialog.step${s}`)}
            </button>
          ))}
        </div>

        <div className="modal-body">
          {error && <p className="error-text">{error}</p>}

          {step === 1 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
              <SourceConnectionForm
                kind={source.kind}
                value={draft.connection ?? {}}
                onChange={(c) => setDraft((d) => ({ ...d, connection: c }))}
              />
              <SourceTestPanel connection={draft.connection ?? {}} />
            </div>
          )}

          {step === 2 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <label className="field-row">
                <span className="field-label">{t("script.label")}</span>
                <textarea
                  className="field-input"
                  rows={8}
                  style={{ fontFamily: "ui-monospace, monospace", maxWidth: "none" }}
                  value={draft.script ?? ""}
                  onChange={(e) => setDraft((d) => ({ ...d, script: e.target.value }))}
                />
              </label>
              <p className="hint-text">{t("script.hint")}</p>
            </div>
          )}

          {step === 3 &&
            (source.kind === "api" ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                {linked && (
                  <LinkedDataArea
                    cubeId={linked.cubeId}
                    cubeLabel={linked.cubeLabel}
                    refreshing={refreshing}
                    onRefresh={refreshArea}
                  />
                )}
                {refreshFlash && <p className="success-text">{refreshFlash}</p>}
                {linked ? (
                  // the source already feeds a cube: its columns are mapped in the cube, not here
                  <p className="hint-text">Die Spalten dieser Quelle ordnest du im Cube zu – ein Klick auf den Namen öffnet das Mapping.</p>
                ) : (
                  <>
                    <ApiAreaChoice
                      mode={apiMode}
                      onMode={setApiMode}
                      areaName={apiAreaName}
                      onAreaName={setApiAreaName}
                      action={
                        apiMode === "A" ? (
                          <button type="button" className="btn" disabled={areaBusy || !areaNameValid()} onClick={createArea}>
                            {areaBusy ? t("dialog.areaCreating") : t("dialog.createArea")}
                          </button>
                        ) : undefined
                      }
                    />
                    {areaFlash && <p className="success-text">{areaFlash}</p>}
                    {apiMode === "B" && legacyMapping}
                  </>
                )}
                {scheduleBlock}
              </div>
            ) : (
              <div>
                {legacyMapping}
                {scheduleBlock}
              </div>
            ))}
        </div>

        <div className="modal-foot">
          {step > 1 && (
            <button type="button" className="btn quiet" onClick={() => setStep((s) => (s - 1) as 1 | 2 | 3)}>
              {t("dialog.back")}
            </button>
          )}
          <span className="modal-foot-spacer" />
          {/* like eazyBI: the settings can be saved from every section */}
          {step < 3 && (
            <button type="button" className="btn" onClick={() => setStep((s) => (s + 1) as 2 | 3)}>
              {t("dialog.next")}
            </button>
          )}
          <button type="button" className="btn primary" disabled={busy} onClick={save}>
            {t("dialog.save")}
          </button>
        </div>
      </div>
    </div>
  );
}
