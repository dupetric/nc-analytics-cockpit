"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useFormatter, useLocale, useTranslations } from "next-intl";
import { jobLabel, type JobStatus } from "./import-job";

type SyncRunItem = {
  id: number;
  jobId: number | null;
  sourceId: string;
  sourceKey: string | null;
  sourceLabel: string | null;
  triggerKind: "manual" | "schedule" | "api";
  triggeredBy: string | null;
  status: "running" | "succeeded" | "failed" | "drift_blocked";
  rowsLoaded: number;
  columnsAdded: string[];
  columnsRemoved: string[];
  driftPolicy: "evolve" | "warn" | "strict";
  extractionMode: string | null;
  durationMs: number;
  errorMessage: string | null;
  startedAt: string;
  finishedAt: string | null;
};

type SyncJobItem = JobStatus & { targetId: string };

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

const tone = { succeeded: "good", drift_blocked: "warn", running: "brand", failed: "bad" };

/**
 * Compact Sync History & Background Queue panel rendered on `/data` (admin only).
 * Shows the latest manual/scheduled source syncs, schema drift warnings/blocks,
 * and active queued jobs for `npm run worker`.
 */
export function SyncHistoryPanel() {
  const t = useTranslations("syncHistory");
  const f = useFormatter();
  const locale = useLocale();
  const request = useRef<AbortController | null>(null);
  const lastLoadedAt = useRef<number>(0);
  const [checked, setChecked] = useState<Date | null>(null);
  const [runs, setRuns] = useState<SyncRunItem[]>([]);
  const [jobs, setJobs] = useState<SyncJobItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [triggering, setTriggering] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [scheduleError, setScheduleError] = useState(false);

  const load = useCallback(async () => {
    if (request.current) return;
    const ctrl = new AbortController();
    request.current = ctrl;
    setLoading(true);
    try {
      const res = await fetch("/api/data/sync-runs?limit=15", { cache: "no-store", signal: ctrl.signal });
      if (!res.ok) throw new Error();
      const body = (await res.json()) as { runs?: SyncRunItem[]; jobs?: SyncJobItem[] };
      if (ctrl.signal.aborted) return;
      const now = new Date();
      lastLoadedAt.current = now.getTime();
      setChecked(now);
      setError(null);
      setRuns(Array.isArray(body.runs) ? body.runs : []);
      setJobs(Array.isArray(body.jobs) ? body.jobs : []);
    } catch {
      if (!ctrl.signal.aborted) setError(t("unavailable"));
    } finally {
      if (request.current === ctrl) {
        request.current = null;
        setLoading(false);
      }
    }
  }, [t]);

  useEffect(() => {
    void load();
    return () => { request.current?.abort(); request.current = null; };
  }, [load]);

  const active = jobs.some((j) => j.status === "queued" || j.status === "running");
  useEffect(() => {
    const onSyncEvent = () => {
      if (!document.hidden) void load();
    };
    const onVisible = () => {
      if (!document.hidden && (active || Date.now() - lastLoadedAt.current >= 60_000)) {
        void load();
      }
    };
    // Only poll periodically while a background sync job is actually queued or running.
    // When idle, refresh on explicit `cockpit:sync` events, manual Refresh, or tab re-focus (>60s).
    const timer = active ? setInterval(onSyncEvent, 3000) : null;
    window.addEventListener("cockpit:sync", onSyncEvent);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      if (timer) clearInterval(timer);
      window.removeEventListener("cockpit:sync", onSyncEvent);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [active, load]);

  async function triggerDue() {
    setTriggering(true);
    setNote(null);
    setScheduleError(false);
    try {
      const res = await fetch("/api/data/sync-jobs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "triggerDue" }),
      });
      if (res.ok) {
        const body = (await res.json()) as { checked?: number; enqueued?: number; processed?: number };
        setNote(t("checkedSchedules", { checked: body.checked ?? 0, queued: body.enqueued ?? 0 }));
        await load();
      } else throw new Error();
    } catch {
      setScheduleError(true);
    } finally {
      setTriggering(false);
    }
  }

  const pendingJobs = jobs.filter((j) => j.status === "queued" || j.status === "running");

  return (
    <section className="report-section">
      <div className="section-head">
        <h2>
          {t("title")} {checked && <span className="count">{runs.length}</span>}
          {pendingJobs.length > 0 && (
            <span className="pill-tag brand" style={{ marginLeft: 8 }}>
              {t("active", { n: pendingJobs.length })}
            </span>
          )}
        </h2>
        <div className="section-actions sync-actions">
          <button
            type="button"
            className="btn quiet"
            disabled={triggering}
            onClick={() => void triggerDue()}
            title={t("scheduleHint")}
          >
            {t(triggering ? "checking" : "checkDue")}
          </button>
          <button type="button" className="btn quiet" disabled={loading} onClick={() => void load()}>
            {t("refresh")}
          </button>
        </div>
      </div>
      {checked && <p className="sync-freshness">{t(error ? "lastGood" : "asOf", { time: f.dateTime(checked, { timeStyle: "short", timeZone: "Europe/Berlin" }) })}</p>}

      {error && (
        <p role="alert" className="error-text">
          {error}
        </p>
      )}
      {pendingJobs.length > 0 && (
        <div className="table-card">
          <table className="admin-table sd-stack">
            <thead>
              <tr>
                <th>{t("source")}</th>
                <th>Status</th>
                <th>{t("attempt")}</th>
              </tr>
            </thead>
            <tbody>
              {pendingJobs.map((j) => (
                <tr key={j.id}>
                  <td data-label={t("source")}>
                    <strong>{j.targetId}</strong>
                  </td>
                  <td data-label="Status">
                    {jobLabel(j, locale === "en")}
                    {j.lastError && <div className="sd-status-meta err">{j.lastError}</div>}
                  </td>
                  <td data-label={t("attempt")}>
                    {j.attempts} / {j.maxAttempts}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {note && (
        <p className="hint-text" role="status" style={{ marginBottom: 10 }}>
          {note}
        </p>
      )}
      {scheduleError && <p role="alert" className="error-text">{t("scheduleError")}</p>}

      {!checked && loading && !error ? (
        <div className="card">
          <p className="empty" role="status">{t("loading")}</p>
        </div>
      ) : runs.length === 0 && (error || pendingJobs.length > 0) ? null : runs.length === 0 ? (
        <div className="card">
          <p className="empty">
            {t("empty")}
          </p>
        </div>
      ) : (
        <div className="table-card">
          <div className="tablewrap">
            <table className="admin-table sd-stack">
              <thead>
                <tr>
                  <th>{t("source")}</th>
                  <th>{t("trigger")}</th>
                  <th>Status</th>
                  <th>{t("rows")}</th>
                  <th>Schema</th>
                  <th>{t("duration")}</th>
                  <th>{t("started")}</th>
                </tr>
              </thead>
              <tbody>
                {runs.map((r) => {
                  const driftBadge =
                    r.columnsAdded.length > 0 || r.columnsRemoved.length > 0 ? (
                      <span
                        className={`pill-tag ${r.columnsRemoved.length > 0 ? "warn" : ""}`}
                        title={[
                           r.columnsAdded.length ? `+: ${r.columnsAdded.join(", ")}` : "",
                           r.columnsRemoved.length ? `−: ${r.columnsRemoved.join(", ")}` : "",
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      >
                        {r.columnsAdded.length > 0 ? `+${r.columnsAdded.length}` : ""}
                        {r.columnsAdded.length > 0 && r.columnsRemoved.length > 0 ? " / " : ""}
                        {r.columnsRemoved.length > 0 ? `-${r.columnsRemoved.length}` : ""}
                      </span>
                    ) : (
                      <span className="sd-status-meta">{t("stable")} ({r.driftPolicy})</span>
                    );

                  return (
                    <tr key={r.id}>
                      <td data-label={t("source")}>
                        <strong>{r.sourceLabel ?? r.sourceId}</strong>
                        {r.errorMessage && (
                          <div
                            className={`sd-status-meta${r.status !== "succeeded" ? " err" : ""}`}
                            title={r.errorMessage}
                            style={{
                              maxWidth: 320,
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {r.errorMessage}
                          </div>
                        )}
                      </td>
                      <td data-label={t("trigger")}>
                        <span>{t(r.triggerKind)}</span>
                        {r.triggeredBy && <div className="sd-status-meta">{r.triggeredBy}</div>}
                      </td>
                      <td data-label="Status"><span className={`pill-tag ${tone[r.status]}`}>{t(r.status)}</span></td>
                      <td data-label={t("rows")} className="mono">
                        {r.status === "succeeded" ? f.number(r.rowsLoaded) : "–"}
                      </td>
                      <td data-label="Schema">{driftBadge}</td>
                      <td data-label={t("duration")} className="mono">
                        {formatDuration(r.durationMs)}
                      </td>
                      <td data-label={t("started")}>{f.dateTime(new Date(r.startedAt), { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/Berlin" })}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </section>
  );
}
