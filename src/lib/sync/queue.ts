import "server-only";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "@/lib/atomic-write";
import { getConfig } from "@/lib/config";
import { getPool, isDatabaseConfigured, query } from "@/lib/db/pool";
import type { SchemaDriftPolicy } from "@/lib/source-types";

/**
 * Durable Background Sync Queue (`sync_jobs`) & Audit History (`sync_runs`).
 *
 * - When PostgreSQL is configured (`DATABASE_URL`), jobs are queued and claimed
 *   transactionally with `FOR UPDATE SKIP LOCKED` so multiple worker instances can
 *   run concurrently without double-processing, and every sync run is persisted in
 *   `sync_runs`.
 * - When `DATABASE_URL` is unset (local dev without Postgres), falls back cleanly
 *   to atomic JSON ring-buffer files in `DATA_MODEL_DIR` so the Sync UI, worker,
 *   and manual refresh history still operate identically.
 */

export type SyncJobStatus = "queued" | "running" | "succeeded" | "failed" | "dead";
export type SyncTriggerKind = "manual" | "schedule" | "api";
export type SyncRunStatus = "running" | "succeeded" | "failed" | "drift_blocked";

export interface SyncJobRecord {
  id: number;
  targetType: "cube_source" | "data_source";
  targetId: string;
  status: SyncJobStatus;
  triggerKind: SyncTriggerKind;
  requestedBy: string | null;
  options: Record<string, unknown>;
  attempts: number;
  maxAttempts: number;
  runAfter: string;
  lockedAt: string | null;
  lockedBy: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SyncRunRecord {
  id: number;
  jobId: number | null;
  sourceId: string;
  sourceKey: string | null;
  sourceLabel: string | null;
  triggerKind: SyncTriggerKind;
  triggeredBy: string | null;
  status: SyncRunStatus;
  rowsLoaded: number;
  columnsAdded: string[];
  columnsRemoved: string[];
  driftPolicy: SchemaDriftPolicy;
  extractionMode: string | null;
  durationMs: number;
  errorMessage: string | null;
  startedAt: string;
  finishedAt: string | null;
}

const MAX_FILE_RUNS = 250;
const MAX_FILE_JOBS = 200;
const STALE_LOCK_MINUTES = 15;

function runsFile(): string {
  return path.resolve(process.cwd(), getConfig().DATA_MODEL_DIR, "sync-runs.json");
}

function jobsFile(): string {
  return path.resolve(process.cwd(), getConfig().DATA_MODEL_DIR, "sync-jobs.json");
}

async function readJsonArray<T>(file: string): Promise<T[]> {
  try {
    const raw = JSON.parse((await readFile(file, "utf8")).replace(/^\uFEFF/, "")) as unknown;
    return Array.isArray(raw) ? (raw as T[]) : [];
  } catch {
    return [];
  }
}

async function writeJsonArray<T>(file: string, items: T[]): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFileAtomic(file, JSON.stringify(items, null, 2));
}

function mapJobRow(row: Record<string, unknown>): SyncJobRecord {
  return {
    id: Number(row.id),
    targetType: row.target_type === "data_source" ? "data_source" : "cube_source",
    targetId: String(row.target_id),
    status: String(row.status) as SyncJobStatus,
    triggerKind: (String(row.trigger_kind) || "manual") as SyncTriggerKind,
    requestedBy: row.requested_by ? String(row.requested_by) : null,
    options: typeof row.options === "object" && row.options !== null ? (row.options as Record<string, unknown>) : {},
    attempts: Number(row.attempts ?? 0),
    maxAttempts: Number(row.max_attempts ?? 3),
    runAfter: row.run_after ? new Date(String(row.run_after)).toISOString() : new Date().toISOString(),
    lockedAt: row.locked_at ? new Date(String(row.locked_at)).toISOString() : null,
    lockedBy: row.locked_by ? String(row.locked_by) : null,
    startedAt: row.started_at ? new Date(String(row.started_at)).toISOString() : null,
    finishedAt: row.finished_at ? new Date(String(row.finished_at)).toISOString() : null,
    lastError: row.last_error ? String(row.last_error) : null,
    createdAt: row.created_at ? new Date(String(row.created_at)).toISOString() : new Date().toISOString(),
    updatedAt: row.updated_at ? new Date(String(row.updated_at)).toISOString() : new Date().toISOString(),
  };
}

function mapRunRow(row: Record<string, unknown>): SyncRunRecord {
  const toStrArray = (v: unknown): string[] =>
    Array.isArray(v) ? v.map((x) => String(x)) : [];
  return {
    id: Number(row.id),
    jobId: row.job_id !== null && row.job_id !== undefined ? Number(row.job_id) : null,
    sourceId: String(row.source_id),
    sourceKey: row.source_key ? String(row.source_key) : null,
    sourceLabel: row.source_label ? String(row.source_label) : null,
    triggerKind: (String(row.trigger_kind) || "manual") as SyncTriggerKind,
    triggeredBy: row.triggered_by ? String(row.triggered_by) : null,
    status: String(row.status) as SyncRunStatus,
    rowsLoaded: Number(row.rows_loaded ?? 0),
    columnsAdded: toStrArray(row.columns_added),
    columnsRemoved: toStrArray(row.columns_removed),
    driftPolicy: (String(row.drift_policy || "evolve") as SchemaDriftPolicy),
    extractionMode: row.extraction_mode ? String(row.extraction_mode) : null,
    durationMs: Number(row.duration_ms ?? 0),
    errorMessage: row.error_message ? String(row.error_message) : null,
    startedAt: row.started_at ? new Date(String(row.started_at)).toISOString() : new Date().toISOString(),
    finishedAt: row.finished_at ? new Date(String(row.finished_at)).toISOString() : null,
  };
}

// ── Sync Jobs (Queue) ────────────────────────────────────────────────────────

/**
 * Enqueues a sync job if no `queued` or `running` job already exists for `targetId`.
 * Returns `{ job, deduplicated }`.
 */
export async function enqueueSyncJob(input: {
  targetType?: "cube_source" | "data_source";
  targetId: string;
  triggerKind?: SyncTriggerKind;
  requestedBy?: string | null;
  options?: Record<string, unknown>;
  maxAttempts?: number;
}): Promise<{ job: SyncJobRecord; deduplicated: boolean }> {
  const targetType = input.targetType ?? "cube_source";
  const triggerKind = input.triggerKind ?? "manual";
  const maxAttempts = Math.max(1, Math.min(10, input.maxAttempts ?? 3));

  if (isDatabaseConfigured()) {
    const existing = await query<Record<string, unknown>>(
      `SELECT * FROM sync_jobs
       WHERE target_type = $1 AND target_id = $2 AND status IN ('queued', 'running')
       ORDER BY id DESC LIMIT 1`,
      [targetType, input.targetId],
    );
    if (existing[0]) {
      return { job: mapJobRow(existing[0]), deduplicated: true };
    }
    const pool = getPool();
    const res = await pool.query(
      `INSERT INTO sync_jobs (target_type, target_id, status, trigger_kind, requested_by, options, max_attempts)
       VALUES ($1, $2, 'queued', $3, $4, $5::jsonb, $6)
       RETURNING *`,
      [
        targetType,
        input.targetId,
        triggerKind,
        input.requestedBy ?? null,
        JSON.stringify(input.options ?? {}),
        maxAttempts,
      ],
    );
    return { job: mapJobRow(res.rows[0] as Record<string, unknown>), deduplicated: false };
  }

  const jobs = await readJsonArray<SyncJobRecord>(jobsFile());
  const dup = jobs.find(
    (j) => j.targetType === targetType && j.targetId === input.targetId && (j.status === "queued" || j.status === "running"),
  );
  if (dup) return { job: dup, deduplicated: true };

  const now = new Date().toISOString();
  const nextId = jobs.reduce((m, j) => Math.max(m, j.id), 0) + 1;
  const job: SyncJobRecord = {
    id: nextId,
    targetType,
    targetId: input.targetId,
    status: "queued",
    triggerKind,
    requestedBy: input.requestedBy ?? null,
    options: input.options ?? {},
    attempts: 0,
    maxAttempts,
    runAfter: now,
    lockedAt: null,
    lockedBy: null,
    startedAt: null,
    finishedAt: null,
    lastError: null,
    createdAt: now,
    updatedAt: now,
  };
  await writeJsonArray(jobsFile(), [job, ...jobs].slice(0, MAX_FILE_JOBS));
  return { job, deduplicated: false };
}

/**
 * Claims the next due sync job atomically (`FOR UPDATE SKIP LOCKED` in PostgreSQL).
 * Also reclaims stale `running` jobs whose worker crashed (>15 minutes old).
 */
export async function claimNextSyncJob(workerId: string): Promise<SyncJobRecord | null> {
  if (isDatabaseConfigured()) {
    const pool = getPool();
    // Reclaim crashed worker locks older than STALE_LOCK_MINUTES
    await pool.query(
      `UPDATE sync_jobs
       SET status = CASE WHEN attempts >= max_attempts THEN 'dead' ELSE 'queued' END,
           locked_at = NULL,
           locked_by = NULL,
           last_error = COALESCE(last_error, 'Worker lock expired (reclaimed)'),
           updated_at = now()
       WHERE status = 'running'
         AND locked_at < now() - ($1::int * interval '1 minute')`,
      [STALE_LOCK_MINUTES],
    );

    const res = await pool.query(
      `WITH next_job AS (
         SELECT id
         FROM sync_jobs
         WHERE status = 'queued' AND run_after <= now()
         ORDER BY run_after ASC, id ASC
         FOR UPDATE SKIP LOCKED
         LIMIT 1
       )
       UPDATE sync_jobs j
       SET status = 'running',
           attempts = j.attempts + 1,
           locked_at = now(),
           locked_by = $1,
           started_at = now(),
           updated_at = now()
       FROM next_job
       WHERE j.id = next_job.id
       RETURNING j.*`,
      [workerId],
    );
    return res.rows[0] ? mapJobRow(res.rows[0] as Record<string, unknown>) : null;
  }

  const jobs = await readJsonArray<SyncJobRecord>(jobsFile());
  const nowMs = Date.now();
  const staleCutoff = nowMs - STALE_LOCK_MINUTES * 60_000;
  let dirty = false;

  for (const j of jobs) {
    if (j.status === "running" && j.lockedAt && new Date(j.lockedAt).getTime() < staleCutoff) {
      j.status = j.attempts >= j.maxAttempts ? "dead" : "queued";
      j.lockedAt = null;
      j.lockedBy = null;
      j.lastError = j.lastError ?? "Worker lock expired (reclaimed)";
      j.updatedAt = new Date(nowMs).toISOString();
      dirty = true;
    }
  }

  const due = jobs
    .filter((j) => j.status === "queued" && new Date(j.runAfter).getTime() <= nowMs)
    .sort((a, b) => a.id - b.id)[0];

  if (!due) {
    if (dirty) await writeJsonArray(jobsFile(), jobs);
    return null;
  }

  const nowIso = new Date(nowMs).toISOString();
  due.status = "running";
  due.attempts += 1;
  due.lockedAt = nowIso;
  due.lockedBy = workerId;
  due.startedAt = nowIso;
  due.updatedAt = nowIso;
  await writeJsonArray(jobsFile(), jobs);
  return { ...due };
}

/** Marks a claimed sync job as succeeded. */
export async function completeSyncJob(jobId: number): Promise<void> {
  if (isDatabaseConfigured()) {
    await getPool().query(
      `UPDATE sync_jobs
       SET status = 'succeeded', locked_at = NULL, locked_by = NULL, finished_at = now(), updated_at = now()
       WHERE id = $1`,
      [jobId],
    );
    return;
  }
  const jobs = await readJsonArray<SyncJobRecord>(jobsFile());
  const nowIso = new Date().toISOString();
  const next = jobs.map((j) =>
    j.id === jobId ? { ...j, status: "succeeded" as const, lockedAt: null, lockedBy: null, finishedAt: nowIso, updatedAt: nowIso } : j,
  );
  await writeJsonArray(jobsFile(), next);
}

/** Marks a claimed sync job as failed, retrying with exponential backoff or moving to `dead`. */
export async function failSyncJob(jobId: number, errorMessage: string, retryable = true): Promise<void> {
  const trimmed = errorMessage.slice(0, 1000);
  if (isDatabaseConfigured()) {
    await getPool().query(
      `UPDATE sync_jobs
       SET status = CASE WHEN $3::boolean AND attempts < max_attempts THEN 'queued' ELSE 'dead' END,
           run_after = CASE
             WHEN $3::boolean AND attempts < max_attempts
             THEN now() + (power(2, GREATEST(attempts - 1, 0))::int * interval '60 seconds')
             ELSE run_after
           END,
           locked_at = NULL,
           locked_by = NULL,
           finished_at = CASE WHEN NOT $3::boolean OR attempts >= max_attempts THEN now() ELSE NULL END,
           last_error = $2,
           updated_at = now()
       WHERE id = $1`,
      [jobId, trimmed, retryable],
    );
    return;
  }
  const jobs = await readJsonArray<SyncJobRecord>(jobsFile());
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const next = jobs.map((j) => {
    if (j.id !== jobId) return j;
    const willRetry = retryable && j.attempts < j.maxAttempts;
    const backoffMs = Math.pow(2, Math.max(0, j.attempts - 1)) * 60_000;
    return {
      ...j,
      status: willRetry ? ("queued" as const) : ("dead" as const),
      runAfter: willRetry ? new Date(nowMs + backoffMs).toISOString() : j.runAfter,
      lockedAt: null,
      lockedBy: null,
      finishedAt: willRetry ? null : nowIso,
      lastError: trimmed,
      updatedAt: nowIso,
    };
  });
  await writeJsonArray(jobsFile(), next);
}

export async function listSyncJobs(opts?: { status?: SyncJobStatus; limit?: number }): Promise<SyncJobRecord[]> {
  const limit = Math.max(1, Math.min(200, opts?.limit ?? 50));
  if (isDatabaseConfigured()) {
    const rows = opts?.status
      ? await query<Record<string, unknown>>(
          `SELECT * FROM sync_jobs WHERE status = $1 ORDER BY created_at DESC, id DESC LIMIT $2`,
          [opts.status, limit],
        )
      : await query<Record<string, unknown>>(
          `SELECT * FROM sync_jobs ORDER BY created_at DESC, id DESC LIMIT $1`,
          [limit],
        );
    return rows.map(mapJobRow);
  }
  const jobs = await readJsonArray<SyncJobRecord>(jobsFile());
  const filtered = opts?.status ? jobs.filter((j) => j.status === opts.status) : jobs;
  return filtered.slice(0, limit);
}

// ── Sync Runs (Audit History) ────────────────────────────────────────────────

export async function recordSyncRun(input: {
  jobId?: number | null;
  sourceId: string;
  sourceKey?: string | null;
  sourceLabel?: string | null;
  triggerKind: SyncTriggerKind;
  triggeredBy?: string | null;
  status: SyncRunStatus;
  rowsLoaded: number;
  columnsAdded?: readonly string[];
  columnsRemoved?: readonly string[];
  driftPolicy: SchemaDriftPolicy;
  extractionMode?: string | null;
  durationMs: number;
  errorMessage?: string | null;
  startedAt: string;
  finishedAt?: string | null;
}): Promise<SyncRunRecord> {
  const finishedAt = input.finishedAt ?? new Date().toISOString();
  const added = [...(input.columnsAdded ?? [])];
  const removed = [...(input.columnsRemoved ?? [])];

  if (isDatabaseConfigured()) {
    const pool = getPool();
    const res = await pool.query(
      `INSERT INTO sync_runs (
         job_id, source_id, source_key, source_label, trigger_kind, triggered_by,
         status, rows_loaded, columns_added, columns_removed, drift_policy,
         extraction_mode, duration_ms, error_message, started_at, finished_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11,$12,$13,$14,$15,$16)
       RETURNING *`,
      [
        input.jobId ?? null,
        input.sourceId,
        input.sourceKey ?? null,
        input.sourceLabel ?? null,
        input.triggerKind,
        input.triggeredBy ?? null,
        input.status,
        input.rowsLoaded,
        JSON.stringify(added),
        JSON.stringify(removed),
        input.driftPolicy,
        input.extractionMode ?? null,
        Math.max(0, Math.round(input.durationMs)),
        input.errorMessage ? input.errorMessage.slice(0, 1000) : null,
        input.startedAt,
        finishedAt,
      ],
    );
    return mapRunRow(res.rows[0] as Record<string, unknown>);
  }

  const runs = await readJsonArray<SyncRunRecord>(runsFile());
  const nextId = runs.reduce((m, r) => Math.max(m, r.id), 0) + 1;
  const record: SyncRunRecord = {
    id: nextId,
    jobId: input.jobId ?? null,
    sourceId: input.sourceId,
    sourceKey: input.sourceKey ?? null,
    sourceLabel: input.sourceLabel ?? null,
    triggerKind: input.triggerKind,
    triggeredBy: input.triggeredBy ?? null,
    status: input.status,
    rowsLoaded: input.rowsLoaded,
    columnsAdded: added,
    columnsRemoved: removed,
    driftPolicy: input.driftPolicy,
    extractionMode: input.extractionMode ?? null,
    durationMs: Math.max(0, Math.round(input.durationMs)),
    errorMessage: input.errorMessage ? input.errorMessage.slice(0, 1000) : null,
    startedAt: input.startedAt,
    finishedAt,
  };
  await writeJsonArray(runsFile(), [record, ...runs].slice(0, MAX_FILE_RUNS));
  return record;
}

export async function listSyncRuns(opts?: { sourceId?: string; limit?: number }): Promise<SyncRunRecord[]> {
  const limit = Math.max(1, Math.min(200, opts?.limit ?? 50));
  if (isDatabaseConfigured()) {
    const rows = opts?.sourceId
      ? await query<Record<string, unknown>>(
          `SELECT * FROM sync_runs WHERE source_id = $1 ORDER BY started_at DESC, id DESC LIMIT $2`,
          [opts.sourceId, limit],
        )
      : await query<Record<string, unknown>>(
          `SELECT * FROM sync_runs ORDER BY started_at DESC, id DESC LIMIT $1`,
          [limit],
        );
    return rows.map(mapRunRow);
  }
  const runs = await readJsonArray<SyncRunRecord>(runsFile());
  const filtered = opts?.sourceId ? runs.filter((r) => r.sourceId === opts.sourceId) : runs;
  return filtered.slice(0, limit);
}

/** Returns the latest sync timestamp for a given `sourceId` (used by scheduler idempotency). */
export async function lastSyncTimestampForSource(sourceId: string): Promise<string | null> {
  const runs = await listSyncRuns({ sourceId, limit: 1 });
  return runs[0]?.startedAt ?? null;
}
