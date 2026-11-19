"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { SourceIcon } from "./SourceIcon";
import { SourceScheduleEditor } from "./SourceScheduleEditor";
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

function norm(s: Partial<SourceConfig>): SourceConfig {
  return {
    connection: { baseUrl: "", token: "", username: "", password: "", ...(s.connection ?? {}) },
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
}: {
  source: DataSource;
  onClose: () => void;
  onSaved?: (s: DataSource) => void;
}) {
  const t = useTranslations("settings.sources");
  const tc = useTranslations("common");
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [draft, setDraft] = useState<SourceConfig>(norm(source.config));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const conn = (patch: Partial<NonNullable<SourceConfig["connection"]>>) =>
    setDraft((d) => ({ ...d, connection: { ...d.connection, ...patch } }));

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
            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              {(
                [
                  ["baseUrl", t("conn.baseUrl")],
                  ["token", t("conn.token")],
                  ["username", t("conn.username")],
                ] as const
              ).map(([key, label]) => (
                <label key={key} className="field-row">
                  <span className="field-label">{label}</span>
                  <input className="field-input" value={draft.connection?.[key] ?? ""} onChange={(e) => conn({ [key]: e.target.value })} />
                </label>
              ))}
              <label className="field-row">
                <span className="field-label">{t("conn.password")}</span>
                <input className="field-input" type="password" value={draft.connection?.password ?? ""} onChange={(e) => conn({ password: e.target.value })} />
              </label>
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

          {step === 3 && (
            <div>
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
              <div className="schedule-sep">
                <h4 className="schedule-title">{t("schedule.title")}</h4>
                <SourceScheduleEditor
                  value={draft.schedule ?? { ...DEFAULT_SOURCE_SCHEDULE }}
                  onChange={(schedule) => setDraft((d) => ({ ...d, schedule }))}
                />
              </div>
            </div>
          )}
        </div>

        <div className="modal-foot">
          {step > 1 && (
            <button type="button" className="btn" onClick={() => setStep((s) => (s - 1) as 1 | 2 | 3)}>
              {t("dialog.back")}
            </button>
          )}
          {step < 3 ? (
            <button type="button" className="btn primary" onClick={() => setStep((s) => (s + 1) as 2 | 3)}>
              {t("dialog.next")}
            </button>
          ) : (
            <button type="button" className="btn primary" disabled={busy} onClick={save}>
              {t("dialog.save")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
