"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import {
  ALERT_KINDS,
  THRESHOLD_AGGREGATES,
  THRESHOLD_OPS,
  WEBHOOK_FORMATS,
  type AlertChannel,
  type AlertDeliveryRecord,
  type AlertDeliveryStatus,
  type AlertKind,
  type AlertRuleRecord,
  type AlertSchedule,
  type ThresholdAggregate,
  type ThresholdOp,
  type WebhookFormat,
} from "@/lib/alerts/types";
import { fetchSettingsJson, formatSettingsError, toSettingsFetchError, type SettingsFetchError } from "./api";
import { SettingsLoadError } from "./SettingsLoadError";

type EligibleReportOption = {
  slug: string;
  title: string;
  team: string;
  cubeId: string | null;
  cubeLabel: string | null;
  measures: { key: string; label: string }[];
};

type AlertsGetResponse = {
  rules: AlertRuleRecord[];
  deliveries: AlertDeliveryRecord[];
  reports: EligibleReportOption[];
  smtpConfigured: boolean;
};

type FormState = {
  editingId: number | null;
  name: string;
  kind: AlertKind;
  enabled: boolean;
  reportSlug: string;
  scheduleMode: AlertSchedule["mode"];
  scheduleTime: string;
  scheduleCron: string;
  condMeasure: string;
  condAggregate: ThresholdAggregate;
  condOp: ThresholdOp;
  condValue: string;
  condCooldown: string;
  channelType: AlertChannel["type"];
  webhookFormat: WebhookFormat;
  webhookUrl: string;
  webhookAuthHeader: string;
  emailTo: string;
  emailSubjectPrefix: string;
};

function emptyForm(defaultReportSlug: string): FormState {
  return {
    editingId: null,
    name: "",
    kind: "digest",
    enabled: true,
    reportSlug: defaultReportSlug,
    scheduleMode: "daily",
    scheduleTime: "08:00",
    scheduleCron: "0 8 * * 1",
    condMeasure: "",
    condAggregate: "total",
    condOp: ">",
    condValue: "100",
    condCooldown: "60",
    channelType: "webhook",
    webhookFormat: "slack",
    webhookUrl: "",
    webhookAuthHeader: "",
    emailTo: "",
    emailSubjectPrefix: "",
  };
}

function formFromRule(rule: AlertRuleRecord): FormState {
  return {
    editingId: rule.id,
    name: rule.name,
    kind: rule.kind,
    enabled: rule.enabled,
    reportSlug: rule.reportSlug,
    scheduleMode: rule.schedule.mode,
    scheduleTime: rule.schedule.time ?? "08:00",
    scheduleCron: rule.schedule.cron ?? "0 8 * * 1",
    condMeasure: rule.condition?.measure ?? "",
    condAggregate: rule.condition?.aggregate ?? "total",
    condOp: rule.condition?.op ?? ">",
    condValue: rule.condition !== null ? String(rule.condition.value) : "100",
    condCooldown: rule.condition !== null ? String(rule.condition.cooldownMinutes) : "60",
    channelType: rule.channel.type,
    webhookFormat: rule.channel.type === "webhook" ? rule.channel.format : "slack",
    webhookUrl: rule.channel.type === "webhook" ? rule.channel.url : "",
    webhookAuthHeader: rule.channel.type === "webhook" ? (rule.channel.authHeader ?? "") : "",
    emailTo: rule.channel.type === "email" ? rule.channel.to.join(", ") : "",
    emailSubjectPrefix: rule.channel.type === "email" ? (rule.channel.subjectPrefix ?? "") : "",
  };
}

function statusTone(status: AlertDeliveryStatus | null): "good" | "warn" | "bad" {
  if (status === "sent") return "good";
  if (status === "ok_no_trigger" || status === "cooldown_skipped") return "warn";
  return "bad";
}

function formatTime(iso: string | null): string {
  if (!iso) return "–";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("de-DE", { timeZone: "Europe/Berlin" });
}

function formatScheduleText(sched: AlertSchedule, t: ReturnType<typeof useTranslations<"settings">>): string {
  if (sched.mode === "cron") return `Cron · ${sched.cron ?? "* * * * *"}`;
  if (sched.mode === "hourly") {
    const mins = (sched.time ?? "00:00").split(":")[1] ?? "00";
    return `${t("alerts.scheduleHourly")} (:${mins} UTC)`;
  }
  return `${t("alerts.scheduleDaily")} ${sched.time ?? "08:00"} UTC`;
}

export function AlertsSection() {
  const t = useTranslations("settings");
  const tc = useTranslations("common");
  const baseId = useId();
  const [rules, setRules] = useState<AlertRuleRecord[]>([]);
  const [deliveries, setDeliveries] = useState<AlertDeliveryRecord[]>([]);
  const [reports, setReports] = useState<EligibleReportOption[]>([]);
  const [smtpConfigured, setSmtpConfigured] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<SettingsFetchError | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState<FormState>(() => emptyForm(""));
  const [saving, setSaving] = useState(false);
  const [busyRuleId, setBusyRuleId] = useState<number | null>(null);
  const [feedback, setFeedback] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const reqIdRef = useRef(0);

  const load = useCallback(async () => {
    const reqId = ++reqIdRef.current;
    setLoading(true);
    try {
      const data = await fetchSettingsJson<AlertsGetResponse>("/api/admin/alerts?limit=50");
      if (reqId !== reqIdRef.current) return;
      setRules(Array.isArray(data.rules) ? data.rules : []);
      setDeliveries(Array.isArray(data.deliveries) ? data.deliveries : []);
      setReports(Array.isArray(data.reports) ? data.reports : []);
      setSmtpConfigured(Boolean(data.smtpConfigured));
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

  const reportBySlug = useMemo(() => new Map(reports.map((r) => [r.slug, r])), [reports]);
  const selectedReport = reportBySlug.get(form.reportSlug);

  function openCreate() {
    setFeedback(null);
    setForm(emptyForm(reports[0]?.slug ?? ""));
    setShowForm(true);
  }

  function openEdit(rule: AlertRuleRecord) {
    setFeedback(null);
    setForm(formFromRule(rule));
    setShowForm(true);
  }

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setFeedback(null);

    try {
      const schedule: AlertSchedule =
        form.scheduleMode === "cron"
          ? { mode: "cron", cron: form.scheduleCron.trim() }
          : { mode: form.scheduleMode, time: form.scheduleTime.trim() || "08:00" };

      const condition =
        form.kind === "threshold"
          ? {
              ...(form.condMeasure.trim() ? { measure: form.condMeasure.trim() } : {}),
              aggregate: form.condAggregate,
              op: form.condOp,
              value: Number(form.condValue),
              cooldownMinutes: Math.max(0, Math.trunc(Number(form.condCooldown) || 0)),
            }
          : null;

      const channel: AlertChannel =
        form.channelType === "webhook"
          ? {
              type: "webhook",
              format: form.webhookFormat,
              url: form.webhookUrl.trim(),
              ...(form.webhookAuthHeader.trim() ? { authHeader: form.webhookAuthHeader.trim() } : {}),
            }
          : {
              type: "email",
              to: form.emailTo
                .split(/[,;\n]+/)
                .map((s) => s.trim())
                .filter(Boolean),
              ...(form.emailSubjectPrefix.trim() ? { subjectPrefix: form.emailSubjectPrefix.trim() } : {}),
            };

      const payload = {
        name: form.name.trim(),
        kind: form.kind,
        enabled: form.enabled,
        reportSlug: form.reportSlug,
        schedule,
        condition,
        channel,
      };

      const url = form.editingId !== null ? `/api/admin/alerts/${form.editingId}` : "/api/admin/alerts";
      const method = form.editingId !== null ? "PUT" : "POST";
      await fetchSettingsJson(url, { method, body: JSON.stringify(payload) });

      setShowForm(false);
      setFeedback({
        kind: "ok",
        text: form.editingId !== null ? t("alerts.savedUpdated") : t("alerts.savedCreated"),
      });
      await load();
    } catch (err) {
      setFeedback({ kind: "err", text: formatSettingsError(err, t("loadError.actionFailed")) });
    } finally {
      setSaving(false);
    }
  }

  async function onToggleEnabled(rule: AlertRuleRecord) {
    setBusyRuleId(rule.id);
    setFeedback(null);
    try {
      await fetchSettingsJson(`/api/admin/alerts/${rule.id}`, {
        method: "PUT",
        body: JSON.stringify({ enabled: !rule.enabled }),
      });
      await load();
    } catch (err) {
      setFeedback({ kind: "err", text: formatSettingsError(err, t("loadError.actionFailed")) });
    } finally {
      setBusyRuleId(null);
    }
  }

  async function onRunRule(rule: AlertRuleRecord, mode: "test" | "manual") {
    setBusyRuleId(rule.id);
    setFeedback(null);
    try {
      const res = await fetchSettingsJson<{
        outcome: { delivery: AlertDeliveryRecord; summary: string | null };
      }>(`/api/admin/alerts/${rule.id}/run`, {
        method: "POST",
        body: JSON.stringify({ mode }),
      });
      const st = res.outcome.delivery.status;
      if (st === "failed") {
        setFeedback({
          kind: "err",
          text: res.outcome.delivery.errorMessage ?? t("alerts.runFailed"),
        });
      } else {
        setFeedback({
          kind: "ok",
          text: `${t(`alerts.status.${st}`)}${res.outcome.summary ? ` · ${res.outcome.summary}` : ""}`,
        });
      }
      await load();
    } catch (err) {
      setFeedback({ kind: "err", text: formatSettingsError(err, t("loadError.actionFailed")) });
    } finally {
      setBusyRuleId(null);
    }
  }

  async function onDeleteRule(rule: AlertRuleRecord) {
    if (!window.confirm(t("alerts.deleteConfirm", { name: rule.name }))) return;
    setBusyRuleId(rule.id);
    setFeedback(null);
    try {
      await fetchSettingsJson(`/api/admin/alerts/${rule.id}`, { method: "DELETE" });
      if (form.editingId === rule.id) setShowForm(false);
      setFeedback({ kind: "ok", text: t("alerts.deleted") });
      await load();
    } catch (err) {
      setFeedback({ kind: "err", text: formatSettingsError(err, t("loadError.actionFailed")) });
    } finally {
      setBusyRuleId(null);
    }
  }

  if (!loaded && loadError) {
    return (
      <section className="settings-section">
        <SettingsLoadError error={loadError} onRetry={() => void load()} retrying={loading} />
      </section>
    );
  }

  if (!loaded) {
    return (
      <section className="settings-section">
        <p className="empty-text">{tc("loading")}</p>
      </section>
    );
  }

  return (
    <section className="settings-section">
      <div className="admin-card">
        <div className="settings-card-head">
          <div className="settings-card-header-stack">
            <h3 className="card-title">{t("alerts.rulesTitle")}</h3>
            <p className="hint-text">{t("alerts.rulesHint")}</p>
          </div>
          <div className="field-actions">
            <button type="button" className="btn small" disabled={loading} onClick={() => void load()}>
              {t("alerts.refresh")}
            </button>
            <button
              type="button"
              className="btn primary small"
              disabled={reports.length === 0}
              onClick={openCreate}
            >
              {t("alerts.newRule")}
            </button>
          </div>
        </div>

        {reports.length === 0 && <p className="hint-text">{t("alerts.noEligibleReports")}</p>}

        {feedback && (
          <p className={feedback.kind === "err" ? "err-text" : "hint-text"} role="status">
            {feedback.text}
          </p>
        )}

        {rules.length === 0 ? (
          <p className="empty-text">{t("alerts.emptyRules")}</p>
        ) : (
          <div className="table-card">
            <table className="admin-table">
              <thead>
                <tr>
                  <th>{t("alerts.col.rule")}</th>
                  <th>{t("alerts.col.type")}</th>
                  <th>{t("alerts.col.schedule")}</th>
                  <th>{t("alerts.col.channel")}</th>
                  <th>{t("alerts.col.status")}</th>
                  <th>{t("alerts.col.actions")}</th>
                </tr>
              </thead>
              <tbody>
                {rules.map((rule) => {
                  const rep = reportBySlug.get(rule.reportSlug);
                  const busy = busyRuleId === rule.id;
                  return (
                    <tr key={rule.id}>
                      <td>
                        <b>{rule.name}</b>
                        <div className="hint-text">
                          {rep ? rep.title : rule.reportSlug}
                        </div>
                      </td>
                      <td>
                        <span className="pill-tag">
                          {rule.kind === "threshold" ? t("alerts.kindThreshold") : t("alerts.kindDigest")}
                        </span>
                        {rule.kind === "threshold" && rule.condition && (
                          <div className="mono hint-text">
                            {rule.condition.aggregate} {rule.condition.op} {rule.condition.value}
                          </div>
                        )}
                      </td>
                      <td className="mono">{formatScheduleText(rule.schedule, t)}</td>
                      <td>
                        {rule.channel.type === "webhook" ? (
                          <div>
                            <span className="pill-tag">{rule.channel.format}</span>
                            <div className="mono hint-text">{rule.channel.url}</div>
                          </div>
                        ) : (
                          <div>
                            <span className="pill-tag">SMTP</span>
                            <div className="mono hint-text">{rule.channel.to.join(", ")}</div>
                          </div>
                        )}
                      </td>
                      <td>
                        <div>
                          <span className={`pill-tag ${rule.enabled ? "good" : "warn"}`}>
                            {rule.enabled ? t("alerts.enabled") : t("alerts.paused")}
                          </span>
                          {rule.lastStatus && (
                            <>
                              {" "}
                              <span className={`pill-tag ${statusTone(rule.lastStatus)}`}>
                                {t(`alerts.status.${rule.lastStatus}`)}
                              </span>
                            </>
                          )}
                        </div>
                        <div className="mono hint-text">{formatTime(rule.lastEvaluatedAt)}</div>
                        {rule.lastError && <div className="err-text">{rule.lastError}</div>}
                      </td>
                      <td>
                        <div className="field-actions">
                          <button
                            type="button"
                            className="btn small"
                            disabled={busy}
                            onClick={() => void onRunRule(rule, "test")}
                            title={t("alerts.testHint")}
                          >
                            {t("alerts.testBtn")}
                          </button>
                          <button
                            type="button"
                            className="btn small"
                            disabled={busy}
                            onClick={() => void onRunRule(rule, "manual")}
                          >
                            {t("alerts.runBtn")}
                          </button>
                          <button
                            type="button"
                            className="btn quiet small"
                            disabled={busy}
                            onClick={() => void onToggleEnabled(rule)}
                          >
                            {rule.enabled ? t("alerts.pauseBtn") : t("alerts.enableBtn")}
                          </button>
                          <button
                            type="button"
                            className="btn quiet small"
                            disabled={busy}
                            onClick={() => openEdit(rule)}
                          >
                            {t("alerts.editBtn")}
                          </button>
                          <button
                            type="button"
                            className="btn danger small"
                            disabled={busy}
                            onClick={() => void onDeleteRule(rule)}
                          >
                            {t("alerts.deleteBtn")}
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {showForm && (
        <div className="admin-card">
          <div className="settings-card-head">
            <div className="settings-card-header-stack">
              <h3 className="card-title">
                {form.editingId !== null ? t("alerts.editTitle") : t("alerts.createTitle")}
              </h3>
              <p className="hint-text">{t("alerts.betrvgHint")}</p>
            </div>
          </div>

          <form className="settings-form-grid" onSubmit={onSubmit}>
            <div className="field-row">
              <label className="field-label" htmlFor={`${baseId}-name`}>
                {t("alerts.field.name")}
              </label>
              <input
                id={`${baseId}-name`}
                className="field-input"
                required
                maxLength={120}
                value={form.name}
                onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                placeholder={t("alerts.field.namePlaceholder")}
              />
            </div>

            <div className="field-row">
              <label className="field-label" htmlFor={`${baseId}-kind`}>
                {t("alerts.field.kind")}
              </label>
              <select
                id={`${baseId}-kind`}
                className="field-input"
                value={form.kind}
                onChange={(e) => setForm((f) => ({ ...f, kind: e.target.value as AlertKind }))}
              >
                {ALERT_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {k === "threshold" ? t("alerts.kindThreshold") : t("alerts.kindDigest")}
                  </option>
                ))}
              </select>
            </div>

            <div className="field-row">
              <label className="field-label" htmlFor={`${baseId}-report`}>
                {t("alerts.field.report")}
              </label>
              <select
                id={`${baseId}-report`}
                className="field-input"
                required
                value={form.reportSlug}
                onChange={(e) => setForm((f) => ({ ...f, reportSlug: e.target.value, condMeasure: "" }))}
              >
                {reports.map((rep) => (
                  <option key={rep.slug} value={rep.slug}>
                    {rep.title}
                    {rep.cubeLabel ? ` (${rep.cubeLabel})` : ""}
                  </option>
                ))}
              </select>
            </div>

            <div className="field-row">
              <label className="field-label" htmlFor={`${baseId}-enabled`}>
                {t("alerts.field.enabled")}
              </label>
              <label style={{ display: "inline-flex", alignItems: "center", gap: "0.5rem" }}>
                <input
                  id={`${baseId}-enabled`}
                  type="checkbox"
                  checked={form.enabled}
                  onChange={(e) => setForm((f) => ({ ...f, enabled: e.target.checked }))}
                />
                <span>{form.enabled ? t("alerts.enabled") : t("alerts.paused")}</span>
              </label>
            </div>

            {form.kind === "threshold" && (
              <>
                <div className="field-row">
                  <label className="field-label" htmlFor={`${baseId}-measure`}>
                    {t("alerts.field.measure")}
                  </label>
                  <select
                    id={`${baseId}-measure`}
                    className="field-input"
                    value={form.condMeasure}
                    onChange={(e) => setForm((f) => ({ ...f, condMeasure: e.target.value }))}
                  >
                    <option value="">{t("alerts.field.measureAuto")}</option>
                    {(selectedReport?.measures ?? []).map((m) => (
                      <option key={m.key} value={m.key}>
                        {m.label} ({m.key})
                      </option>
                    ))}
                  </select>
                </div>

                <div className="field-row">
                  <label className="field-label" htmlFor={`${baseId}-agg`}>
                    {t("alerts.field.aggregate")}
                  </label>
                  <select
                    id={`${baseId}-agg`}
                    className="field-input"
                    value={form.condAggregate}
                    onChange={(e) =>
                      setForm((f) => ({ ...f, condAggregate: e.target.value as ThresholdAggregate }))
                    }
                  >
                    {THRESHOLD_AGGREGATES.map((agg) => (
                      <option key={agg} value={agg}>
                        {t(`alerts.agg.${agg}`)}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="field-row">
                  <label className="field-label" htmlFor={`${baseId}-op`}>
                    {t("alerts.field.operator")}
                  </label>
                  <select
                    id={`${baseId}-op`}
                    className="field-input"
                    value={form.condOp}
                    onChange={(e) => setForm((f) => ({ ...f, condOp: e.target.value as ThresholdOp }))}
                  >
                    {THRESHOLD_OPS.map((op) => (
                      <option key={op} value={op}>
                        {op}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="field-row">
                  <label className="field-label" htmlFor={`${baseId}-val`}>
                    {t("alerts.field.thresholdValue")}
                  </label>
                  <input
                    id={`${baseId}-val`}
                    type="number"
                    step="any"
                    required
                    className="field-input"
                    value={form.condValue}
                    onChange={(e) => setForm((f) => ({ ...f, condValue: e.target.value }))}
                  />
                </div>

                <div className="field-row">
                  <label className="field-label" htmlFor={`${baseId}-cooldown`}>
                    {t("alerts.field.cooldown")}
                  </label>
                  <input
                    id={`${baseId}-cooldown`}
                    type="number"
                    min={0}
                    max={10080}
                    step={1}
                    required
                    className="field-input"
                    value={form.condCooldown}
                    onChange={(e) => setForm((f) => ({ ...f, condCooldown: e.target.value }))}
                  />
                </div>
              </>
            )}

            <div className="field-row">
              <label className="field-label" htmlFor={`${baseId}-sched-mode`}>
                {t("alerts.field.scheduleMode")}
              </label>
              <select
                id={`${baseId}-sched-mode`}
                className="field-input"
                value={form.scheduleMode}
                onChange={(e) =>
                  setForm((f) => ({ ...f, scheduleMode: e.target.value as AlertSchedule["mode"] }))
                }
              >
                <option value="daily">{t("alerts.scheduleDaily")}</option>
                <option value="hourly">{t("alerts.scheduleHourly")}</option>
                <option value="cron">{t("alerts.scheduleCron")}</option>
              </select>
            </div>

            {form.scheduleMode === "cron" ? (
              <div className="field-row">
                <label className="field-label" htmlFor={`${baseId}-cron`}>
                  {t("alerts.field.cron")}
                </label>
                <input
                  id={`${baseId}-cron`}
                  className="field-input mono"
                  required
                  value={form.scheduleCron}
                  onChange={(e) => setForm((f) => ({ ...f, scheduleCron: e.target.value }))}
                  placeholder="0 8 * * 1"
                />
              </div>
            ) : (
              <div className="field-row">
                <label className="field-label" htmlFor={`${baseId}-time`}>
                  {t("alerts.field.timeUtc")}
                </label>
                <input
                  id={`${baseId}-time`}
                  className="field-input mono"
                  required
                  pattern="\d{1,2}:\d{2}"
                  value={form.scheduleTime}
                  onChange={(e) => setForm((f) => ({ ...f, scheduleTime: e.target.value }))}
                  placeholder="08:00"
                />
              </div>
            )}

            <div className="field-row">
              <label className="field-label" htmlFor={`${baseId}-channel-type`}>
                {t("alerts.field.channelType")}
              </label>
              <select
                id={`${baseId}-channel-type`}
                className="field-input"
                value={form.channelType}
                onChange={(e) =>
                  setForm((f) => ({ ...f, channelType: e.target.value as AlertChannel["type"] }))
                }
              >
                <option value="webhook">{t("alerts.channelWebhook")}</option>
                <option value="email">{t("alerts.channelEmail")}</option>
              </select>
            </div>

            {form.channelType === "webhook" ? (
              <>
                <div className="field-row">
                  <label className="field-label" htmlFor={`${baseId}-wh-format`}>
                    {t("alerts.field.webhookFormat")}
                  </label>
                  <select
                    id={`${baseId}-wh-format`}
                    className="field-input"
                    value={form.webhookFormat}
                    onChange={(e) =>
                      setForm((f) => ({ ...f, webhookFormat: e.target.value as WebhookFormat }))
                    }
                  >
                    {WEBHOOK_FORMATS.map((fmt) => (
                      <option key={fmt} value={fmt}>
                        {t(`alerts.format.${fmt}`)}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="field-row">
                  <label className="field-label" htmlFor={`${baseId}-wh-url`}>
                    {t("alerts.field.webhookUrl")}
                  </label>
                  <input
                    id={`${baseId}-wh-url`}
                    className="field-input mono"
                    required
                    value={form.webhookUrl}
                    onChange={(e) => setForm((f) => ({ ...f, webhookUrl: e.target.value }))}
                    placeholder="https://hooks.slack.com/services/..."
                  />
                </div>

                <div className="field-row">
                  <label className="field-label" htmlFor={`${baseId}-wh-auth`}>
                    {t("alerts.field.authHeader")}
                  </label>
                  <input
                    id={`${baseId}-wh-auth`}
                    className="field-input mono"
                    value={form.webhookAuthHeader}
                    onChange={(e) => setForm((f) => ({ ...f, webhookAuthHeader: e.target.value }))}
                    placeholder={t("alerts.field.authHeaderPlaceholder")}
                  />
                </div>
              </>
            ) : (
              <>
                {!smtpConfigured && (
                  <div className="field-row">
                    <span className="field-label">&nbsp;</span>
                    <p className="err-text">{t("alerts.smtpNotConfigured")}</p>
                  </div>
                )}

                <div className="field-row">
                  <label className="field-label" htmlFor={`${baseId}-email-to`}>
                    {t("alerts.field.emailTo")}
                  </label>
                  <input
                    id={`${baseId}-email-to`}
                    className="field-input"
                    required
                    value={form.emailTo}
                    onChange={(e) => setForm((f) => ({ ...f, emailTo: e.target.value }))}
                    placeholder="ops@example.com, lead@example.com"
                  />
                </div>

                <div className="field-row">
                  <label className="field-label" htmlFor={`${baseId}-email-prefix`}>
                    {t("alerts.field.subjectPrefix")}
                  </label>
                  <input
                    id={`${baseId}-email-prefix`}
                    className="field-input"
                    maxLength={60}
                    value={form.emailSubjectPrefix}
                    onChange={(e) => setForm((f) => ({ ...f, emailSubjectPrefix: e.target.value }))}
                    placeholder="[SLA]"
                  />
                </div>
              </>
            )}

            <div className="field-row">
              <span className="field-label">&nbsp;</span>
              <div className="field-actions">
                <button type="submit" className="btn primary small" disabled={saving}>
                  {saving ? tc("saving") : tc("save")}
                </button>
                <button
                  type="button"
                  className="btn quiet small"
                  disabled={saving}
                  onClick={() => setShowForm(false)}
                >
                  {tc("cancel")}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}

      <div className="admin-card">
        <div className="settings-card-head">
          <div className="settings-card-header-stack">
            <h3 className="card-title">{t("alerts.historyTitle")}</h3>
            <p className="hint-text">{t("alerts.historyHint")}</p>
          </div>
        </div>

        {deliveries.length === 0 ? (
          <p className="empty-text">{t("alerts.emptyHistory")}</p>
        ) : (
          <div className="table-card">
            <table className="admin-table">
              <thead>
                <tr>
                  <th>{t("alerts.historyCol.time")}</th>
                  <th>{t("alerts.historyCol.rule")}</th>
                  <th>{t("alerts.historyCol.trigger")}</th>
                  <th>{t("alerts.historyCol.status")}</th>
                  <th>{t("alerts.historyCol.value")}</th>
                  <th>{t("alerts.historyCol.details")}</th>
                </tr>
              </thead>
              <tbody>
                {deliveries.map((d) => (
                  <tr key={d.id}>
                    <td className="mono">{formatTime(d.createdAt)}</td>
                    <td>{d.ruleName}</td>
                    <td className="mono">{t(`alerts.trigger.${d.triggerKind}`)}</td>
                    <td>
                      <span className={`pill-tag ${statusTone(d.status)}`}>
                        {t(`alerts.status.${d.status}`)}
                      </span>
                    </td>
                    <td className="mono">{d.measuredValue !== null ? d.measuredValue : "–"}</td>
                    <td>
                      {d.errorMessage ? (
                        <span className="err-text">{d.errorMessage}</span>
                      ) : (
                        <span>{d.summary ?? "–"}</span>
                      )}
                      <span className="mono hint-text"> · {d.durationMs} ms</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
}
