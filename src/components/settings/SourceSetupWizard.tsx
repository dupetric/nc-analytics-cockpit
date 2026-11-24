"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { SourceIcon } from "./SourceIcon";
import { SourceScheduleEditor } from "./SourceScheduleEditor";
import {
  DEFAULT_SOURCE_SCHEDULE,
  SOURCE_CUBE_IDS,
  SOURCE_KINDS,
  type DataSource,
  type SourceConfig,
  type SourceKind,
  type SourceMapping,
} from "@/lib/source-types";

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

type WizardState = {
  kind: SourceKind;
  key: string;
  name: string;
  config: SourceConfig;
};

const STEPS = ["type", "basics", "connection", "script", "mapping", "schedule", "finish"] as const;

function emptyMappingRow(): SourceMapping {
  return { from: "", to: "", type: "dims" };
}

export function SourceSetupWizard({
  onDone,
  onCancel,
}: {
  onDone: (s: DataSource) => void;
  onCancel: () => void;
}) {
  const t = useTranslations("settings.sources");
  const tc = useTranslations("common");
  const wiz = (k: string) => t(`wizard.${k}`);
  const [stepIdx, setStepIdx] = useState(0);
  const [state, setState] = useState<WizardState>({
    kind: "tidi",
    key: "",
    name: "",
    config: {
      connection: { baseUrl: "", token: "", username: "", password: "" },
      script: "",
      cube: "",
      mapping: [],
      schedule: { ...DEFAULT_SOURCE_SCHEDULE },
    },
  });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const step = STEPS[stepIdx];
  const last = stepIdx === STEPS.length - 1;

  const set = <K extends keyof WizardState>(key: K, value: WizardState[K]) => setState((s) => ({ ...s, [key]: value }));
  const conn = (patch: Partial<NonNullable<SourceConfig["connection"]>>) =>
    setState((s) => ({ ...s, config: { ...s.config, connection: { ...s.config.connection, ...patch } } }));
  const setMapping = (i: number, patch: Partial<SourceMapping>) =>
    setState((s) => ({ ...s, config: { ...s.config, mapping: (s.config.mapping ?? []).map((m, j) => (j === i ? { ...m, ...patch } : m)) } }));

  function canContinue(): boolean {
    if (step === "basics") return state.key.trim().length > 0 && state.name.trim().length > 0;
    return true;
  }

  /** Lesbare Anzeige des Import-Zeitplans für die Übersicht. */
  function scheduleLabel(): string {
    const sch = state.config.schedule;
    if (!sch) return t("schedule.modes.manual");
    const base = t(`schedule.modes.${sch.mode}`);
    if (sch.mode === "daily") return `${base} · ${sch.time ?? "08:00"}`;
    if (sch.mode === "cron") return `${base} · ${sch.cron || "0 8 * * *"}`;
    return base;
  }

  function next() {
    if (!canContinue()) return;
    setError(null);
    setStepIdx((i) => Math.min(i + 1, STEPS.length - 1));
  }

  async function create() {
    setError(null);
    setBusy(true);
    try {
      const created = await fetchJson<DataSource>("/api/admin/sources", {
        method: "POST",
        body: JSON.stringify({ key: state.key.trim(), name: state.name.trim(), kind: state.kind, config: state.config, enabled: true }),
      });
      onDone(created);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  return (
    <div className="wizard-backdrop">
      <div
        className={`wizard${step === "mapping" ? " wizard--full" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-label={wiz("titleCreate")}
      >
        <header className="wizard-head">
          <span className="wizard-icon">
            <SourceIcon kind={state.kind} className="source-icon" />
          </span>
          <div className="wizard-title">
            <h3>{wiz("titleCreate")}</h3>
            <p className="wizard-sub">{state.name.trim() || t(`types.${state.kind}`)}</p>
          </div>
          <button type="button" className="icon-close" onClick={onCancel} aria-label={wiz("backTitle")} title={wiz("backTitle")}>
            ✕
          </button>
        </header>

        <nav className="wizard-steps" aria-label="Wizard-Steps">
          {STEPS.map((s, i) => (
            <button
              key={s}
              type="button"
              className={`wizard-step${i === stepIdx ? " active" : ""}${i < stepIdx ? " done" : ""}`}
              onClick={() => i < stepIdx && setStepIdx(i)}
            >
              <span className="wizard-step-num">{i + 1}</span>
              <span className="wizard-step-label">{wiz(`steps.${s}`)}</span>
            </button>
          ))}
        </nav>

        <div className="wizard-body">
          {error && <p className="error-text">{error}</p>}

          {step === "type" && (
            <div className="wizard-card">
              <h4>{wiz("typeTitle")}</h4>
              <p className="hint-text">{wiz("typeHint")}</p>
              <div className="source-type-grid">
                {SOURCE_KINDS.map((k) => (
                  <button
                    key={k}
                    type="button"
                    className={`source-type-card${state.kind === k ? " on" : ""}`}
                    onClick={() => {
                      set("kind", k);
                      next();
                    }}
                  >
                    <SourceIcon kind={k} className="source-icon" />
                    <span>{t(`types.${k}`)}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {step === "basics" && (
            <div className="wizard-card">
              <h4>{wiz("basicsTitle")}</h4>
              <p className="hint-text">{wiz("basicsHint")}</p>
              <div className="field-row">
                <label className="field-label">{t("col.key")}</label>
                <input className="field-input mono" value={state.key} placeholder={state.kind} onChange={(e) => set("key", e.target.value.replace(/\s/g, ""))} />
              </div>
              <div className="field-row">
                <label className="field-label">{t("col.name")}</label>
                <input className="field-input" value={state.name} placeholder={t(`types.${state.kind}`)} onChange={(e) => set("name", e.target.value)} />
              </div>
            </div>
          )}

          {step === "connection" && (
            <div className="wizard-card">
              <h4>{wiz("connectionTitle")}</h4>
              <div className="field-row">
                <label className="field-label">{t("conn.baseUrl")}</label>
                <input className="field-input mono" value={state.config.connection?.baseUrl ?? ""} placeholder="https://… oder datei.json" onChange={(e) => conn({ baseUrl: e.target.value })} />
              </div>
              <div className="field-row">
                <label className="field-label">{t("conn.token")}</label>
                <input className="field-input mono" value={state.config.connection?.token ?? ""} onChange={(e) => conn({ token: e.target.value })} />
              </div>
              <div className="field-row">
                <label className="field-label">{t("conn.username")}</label>
                <input className="field-input" value={state.config.connection?.username ?? ""} onChange={(e) => conn({ username: e.target.value })} autoComplete="off" />
              </div>
              <div className="field-row">
                <label className="field-label">{t("conn.password")}</label>
                <input className="field-input" type="password" value={state.config.connection?.password ?? ""} onChange={(e) => conn({ password: e.target.value })} autoComplete="new-password" />
              </div>
            </div>
          )}

          {step === "script" && (
            <div className="wizard-card">
              <h4>{wiz("scriptTitle")}</h4>
              <label className="field-row">
                <span className="field-label">{t("script.label")}</span>
                <textarea
                  className="field-input"
                  rows={8}
                  style={{ fontFamily: "ui-monospace, monospace", maxWidth: "none" }}
                  value={state.config.script ?? ""}
                  onChange={(e) => setState((s) => ({ ...s, config: { ...s.config, script: e.target.value } }))}
                />
              </label>
              <p className="hint-text">{t("script.hint")}</p>
            </div>
          )}

          {step === "mapping" && (
            <div className="wizard-card wizard-card--mapping-wide">
              <h4>{wiz("mappingTitle")}</h4>
              <div className="field-row">
                <label className="field-label">{t("mapping.cube")}</label>
                <select className="field-input" value={state.config.cube ?? ""} onChange={(e) => setState((s) => ({ ...s, config: { ...s.config, cube: e.target.value } }))}>
                  <option value="">{t("mapping.noCube")}</option>
                  {SOURCE_CUBE_IDS.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </div>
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
                    {(state.config.mapping ?? []).map((m, i) => (
                      <tr key={i}>
                        <td>
                          <input className="field-input" value={m.from} onChange={(e) => setMapping(i, { from: e.target.value })} />
                        </td>
                        <td>
                          <input className="field-input" value={m.to} onChange={(e) => setMapping(i, { to: e.target.value })} />
                        </td>
                        <td>
                          <select className="field-input" value={m.type ?? ""} onChange={(e) => setMapping(i, { type: e.target.value })}>
                            <option value="dims">{t("mapping.typeDims")}</option>
                            <option value="measure">{t("mapping.typeMeasure")}</option>
                          </select>
                        </td>
                        <td className="row-actions">
                          <button type="button" className="btn small ghost danger" onClick={() => setState((s) => ({ ...s, config: { ...s.config, mapping: (s.config.mapping ?? []).filter((_, j) => j !== i) } }))}>
                            {tc("remove")}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {(state.config.mapping ?? []).length === 0 && <p className="empty-text">{t("mapping.empty")}</p>}
              <div style={{ marginTop: 8 }}>
                <button type="button" className="btn small ghost" onClick={() => setState((s) => ({ ...s, config: { ...s.config, mapping: [...(s.config.mapping ?? []), emptyMappingRow()] } }))}>
                  {t("mapping.add")}
                </button>
              </div>
            </div>
          )}

          {step === "schedule" && (
            <div className="wizard-card wizard-card--mapping-wide">
              <h4>{wiz("scheduleTitle")}</h4>
              <p className="hint-text">{wiz("scheduleHint")}</p>
              <SourceScheduleEditor
                value={state.config.schedule ?? { ...DEFAULT_SOURCE_SCHEDULE }}
                onChange={(schedule) => setState((s) => ({ ...s, config: { ...s.config, schedule } }))}
              />
            </div>
          )}

          {step === "finish" && (
            <div className="wizard-card">
              <h4>{wiz("finishTitle")}</h4>
              <p className="hint-text">{wiz("finishHint")}</p>
              <dl className="wizard-review">
                <dt>{wiz("reviewKind")}</dt>
                <dd>{t(`types.${state.kind}`)}</dd>
                <dt>{wiz("reviewKey")}</dt>
                <dd className="mono">{state.key || state.kind}</dd>
                <dt>{wiz("reviewName")}</dt>
                <dd>{state.name}</dd>
                <dt>{wiz("reviewCube")}</dt>
                <dd>{state.config.cube || t("mapping.noCube")}</dd>
                <dt>{wiz("reviewMapping")}</dt>
                <dd>{(state.config.mapping ?? []).length > 0 ? (state.config.mapping ?? []).length : 0}</dd>
                <dt>{wiz("reviewSchedule")}</dt>
                <dd>{scheduleLabel()}</dd>
              </dl>
            </div>
          )}
        </div>

        <footer className="wizard-foot">
          {stepIdx > 0 && (
            <button type="button" className="btn ghost" onClick={() => setStepIdx((i) => i - 1)}>
              {t("dialog.back")}
            </button>
          )}
          <div className="wizard-foot-spacer" />
          {!last ? (
            <button type="button" className="btn primary" disabled={!canContinue()} onClick={next}>
              {t("dialog.next")}
            </button>
          ) : (
            <button type="button" className="btn primary" disabled={busy} onClick={create}>
              {busy ? wiz("creating") : wiz("create")}
            </button>
          )}
        </footer>
      </div>
    </div>
  );
}
