"use client";

import { useCallback, useEffect, useState } from "react";
import { fmt } from "@/components/format";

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

type SyncJobItem = {
  id: number;
  targetId: string;
  status: "queued" | "running" | "succeeded" | "failed" | "dead";
  triggerKind: "manual" | "schedule" | "api";
  attempts: number;
  maxAttempts: number;
  createdAt: string;
};

const WHEN = new Intl.DateTimeFormat("de-DE", {
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "Europe/Berlin",
});

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

function triggerLabel(kind: SyncRunItem["triggerKind"]): string {
  if (kind === "schedule") return "Zeitplan";
  if (kind === "api") return "API";
  return "Manuell";
}

function statusPill(status: SyncRunItem["status"]) {
  if (status === "succeeded") return <span className="pill-tag good">OK</span>;
  if (status === "drift_blocked") return <span className="pill-tag warn">Schema blockiert</span>;
  if (status === "running") return <span className="pill-tag brand">Läuft …</span>;
  return <span className="pill-tag bad">Fehlgeschlagen</span>;
}

/**
 * Compact Sync History & Background Queue panel rendered on `/data` (admin only).
 * Shows the latest manual/scheduled source syncs, schema drift warnings/blocks,
 * and active queued jobs for `npm run worker`.
 */
export function SyncHistoryPanel() {
  const [runs, setRuns] = useState<SyncRunItem[]>([]);
  const [jobs, setJobs] = useState<SyncJobItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [triggering, setTriggering] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/data/sync-runs?limit=15", { cache: "no-store" });
      if (!res.ok) return;
      const body = (await res.json()) as { runs?: SyncRunItem[]; jobs?: SyncJobItem[] };
      setRuns(Array.isArray(body.runs) ? body.runs : []);
      setJobs(Array.isArray(body.jobs) ? body.jobs : []);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function triggerDue() {
    setTriggering(true);
    setNote(null);
    try {
      const res = await fetch("/api/data/sync-jobs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "triggerDue", runNow: true }),
      });
      if (res.ok) {
        const body = (await res.json()) as { checked?: number; enqueued?: number; processed?: number };
        setNote(
          `Geprüft: ${body.checked ?? 0} geplante Quelle(n), eingereiht: ${body.enqueued ?? 0}, ausgeführt: ${body.processed ?? 0}.`,
        );
        await load();
      }
    } finally {
      setTriggering(false);
    }
  }

  const pendingJobs = jobs.filter((j) => j.status === "queued" || j.status === "running");

  return (
    <section className="report-section">
      <div className="section-head">
        <h2>
          Sync-Verlauf &amp; Queue <span className="count">{runs.length}</span>
          {pendingJobs.length > 0 && (
            <span className="pill-tag brand" style={{ marginLeft: 8 }}>
              {pendingJobs.length} aktiv in Queue
            </span>
          )}
        </h2>
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <button
            type="button"
            className="btn quiet"
            disabled={triggering}
            onClick={() => void triggerDue()}
            title="Prüft alle geplanten Quellen (hourly/daily/cron) und führt fällige Imports direkt aus"
          >
            {triggering ? "Prüfe Zeitpläne …" : "Fällige Syncs prüfen"}
          </button>
          <button type="button" className="btn quiet" disabled={loading} onClick={() => void load()}>
            Aktualisieren
          </button>
        </div>
      </div>

      {note && (
        <p className="hint-text" role="status" style={{ marginBottom: 10 }}>
          {note}
        </p>
      )}

      {loading && runs.length === 0 ? (
        <div className="card">
          <p className="empty">Sync-Verlauf wird geladen …</p>
        </div>
      ) : runs.length === 0 ? (
        <div className="card">
          <p className="empty">
            Noch keine Import-Läufe protokolliert. Jeder manuelle Import oder Hintergrund-Sync (
            <code className="mono">npm run worker</code>) erscheint automatisch hier mit Zeilenanzahl, Schema-Drift und
            Laufzeit.
          </p>
        </div>
      ) : (
        <div className="table-card">
          <div className="tablewrap">
            <table className="admin-table">
              <thead>
                <tr>
                  <th>Quelle</th>
                  <th>Auslöser</th>
                  <th>Status</th>
                  <th>Zeilen</th>
                  <th>Schema</th>
                  <th>Dauer</th>
                  <th>Zeitpunkt</th>
                </tr>
              </thead>
              <tbody>
                {runs.map((r) => {
                  const driftBadge =
                    r.columnsAdded.length > 0 || r.columnsRemoved.length > 0 ? (
                      <span
                        className={`pill-tag ${r.columnsRemoved.length > 0 ? "warn" : ""}`}
                        title={[
                          r.columnsAdded.length ? `Neu: ${r.columnsAdded.join(", ")}` : "",
                          r.columnsRemoved.length ? `Entfernt: ${r.columnsRemoved.join(", ")}` : "",
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      >
                        {r.columnsAdded.length > 0 ? `+${r.columnsAdded.length}` : ""}
                        {r.columnsAdded.length > 0 && r.columnsRemoved.length > 0 ? " / " : ""}
                        {r.columnsRemoved.length > 0 ? `-${r.columnsRemoved.length}` : ""}
                      </span>
                    ) : (
                      <span className="sd-status-meta">Stabil ({r.driftPolicy})</span>
                    );

                  return (
                    <tr key={r.id}>
                      <td data-label="Quelle">
                        <strong>{r.sourceLabel ?? r.sourceId}</strong>
                        {r.errorMessage && (
                          <div
                            className={`sd-status-meta${r.status !== "succeeded" ? " err" : ""}`}
                            title={r.errorMessage}
                            style={{ maxWidth: 320, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                          >
                            {r.errorMessage}
                          </div>
                        )}
                      </td>
                      <td data-label="Auslöser">
                        <span>{triggerLabel(r.triggerKind)}</span>
                        {r.triggeredBy && <div className="sd-status-meta">{r.triggeredBy}</div>}
                      </td>
                      <td data-label="Status">{statusPill(r.status)}</td>
                      <td data-label="Zeilen" className="mono">
                        {r.status === "succeeded" ? fmt(r.rowsLoaded) : "–"}
                      </td>
                      <td data-label="Schema">{driftBadge}</td>
                      <td data-label="Dauer" className="mono">
                        {formatDuration(r.durationMs)}
                      </td>
                      <td data-label="Zeitpunkt">{WHEN.format(new Date(r.startedAt))}</td>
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
