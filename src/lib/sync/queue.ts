import "server-only";
import { mkdir, readFile } from "node:fs/promises";
import { lock } from "proper-lockfile";
import type { PoolClient } from "pg";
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
    if (!Array.isArray(raw)) throw new Error("Invalid sync store");
    return raw as T[];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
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
  const toStrArray = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => String(x)) : []);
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
    driftPolicy: String(row.drift_policy || "evolve") as SchemaDriftPolicy,
    extractionMode: row.extraction_mode ? String(row.extraction_mode) : null,
    durationMs: Number(row.duration_ms ?? 0),
    errorMessage: row.error_message ? String(row.error_message) : null,
    startedAt: row.started_at ? new Date(String(row.started_at)).toISOString() : new Date().toISOString(),
    finishedAt: row.finished_at ? new Date(String(row.finished_at)).toISOString() : null,
  };
}

// ── Sync Jobs (Queue) ────────────────────────────────────────────────────────

// Hold locks only around short queue mutations. Never hold a connection during network I/O.
async function atomic<T>(fn: (db?: PoolClient) => Promise<T>): Promise<T> {
  if (!isDatabaseConfigured()) {
    await mkdir(path.dirname(jobsFile()), { recursive: true });
    const release = await lock(jobsFile(), {
      realpath: false,
      stale: 30000,
      retries: { retries: 60, minTimeout: 15, maxTimeout: 150, randomize: true },
    });
    try {
      return await fn();
    } finally {
      await release();
    }
  }
  const db = await getPool().connect();
  try {
    await db.query("BEGIN");
    const result = await fn(db);
    await db.query("COMMIT");
    return result;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    db.release();
  }
}

function active(job: SyncJobRecord) {
  return job.status === "running" || job.status === "queued";
}

export async function enqueueSyncJob(input: {
  targetType?: "cube_source" | "data_source";
  targetId: string;
  triggerKind?: SyncTriggerKind;
  requestedBy?: string | null;
  options?: Record<string, unknown>;
  maxAttempts?: number;
  // Suppress a scheduled enqueue if another worker finished this slot during evaluation.
  scheduledSince?: string;
}): Promise<{ job: SyncJobRecord; deduplicated: boolean }> {
  const targetType = input.targetType ?? "cube_source";
  const triggerKind = input.triggerKind ?? "manual";
  const maxAttempts = Math.max(1, Math.min(10, input.maxAttempts ?? 3));
  return atomic(async (db) => {
    if (db) {
      // The advisory lock and the SELECT must be separate statements under READ COMMITTED.
      await db.query("SELECT pg_advisory_xact_lock(6217, hashtext($1))", [input.targetId]);
      const existing = await db.query(
        `SELECT * FROM sync_jobs WHERE target_id=$1 AND
          (status IN ('queued','running') OR started_at >= $2::timestamptz)
          ORDER BY (status IN ('queued','running')) DESC,id DESC LIMIT 1`,
        [input.targetId, input.scheduledSince ?? null],
      );
      if (existing.rows.length) return { job: mapJobRow(existing.rows[0]), deduplicated: true };
      const res = await db.query(
        `INSERT INTO sync_jobs (target_type,target_id,status,trigger_kind,requested_by,options,max_attempts)
          VALUES ($1,$2,'queued',$3,$4,$5::jsonb,$6) RETURNING *`,
        [
          targetType,
          input.targetId,
          triggerKind,
          input.requestedBy ?? null,
          JSON.stringify(input.options ?? {}),
          maxAttempts,
        ],
      );
      return { job: mapJobRow(res.rows[0]), deduplicated: false };
    }
    const jobs = await readJsonArray<SyncJobRecord>(jobsFile());
    const dup = jobs.find(
      (j) =>
        j.targetId === input.targetId &&
        (active(j) || (input.scheduledSince && j.startedAt && j.startedAt >= input.scheduledSince)),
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
    const retained = [job, ...jobs];
    let history = MAX_FILE_JOBS;
    await writeJsonArray(
      jobsFile(),
      retained.filter((j) => active(j) || history-- > 0),
    );
    return { job, deduplicated: false };
  });
}

// A specific ID lets the legacy synchronous endpoint claim only its own request.
export async function claimNextSyncJob(workerId: string, jobId?: number): Promise<SyncJobRecord | null> {
  return atomic(async (db) => {
    if (db) {
      await db.query(
        `UPDATE sync_jobs SET status=CASE WHEN attempts>=max_attempts THEN 'dead' ELSE 'queued' END,
         locked_at=NULL,locked_by=NULL,last_error='Worker lock expired',updated_at=now(),
         finished_at=CASE WHEN attempts>=max_attempts THEN now() ELSE NULL END
         WHERE status='running' AND locked_at < now() - ($1::int * interval '1 minute')`,
        [STALE_LOCK_MINUTES],
      );
      const result = await db.query(
        `WITH next_job AS (
           SELECT id FROM sync_jobs WHERE status='queued' AND run_after<=now() AND ($2::bigint IS NULL OR id=$2)
           ORDER BY run_after,id FOR UPDATE SKIP LOCKED LIMIT 1
         ) UPDATE sync_jobs j SET status='running',attempts=j.attempts+1,locked_at=now(),locked_by=$1,
           started_at=now(),updated_at=now() FROM next_job WHERE j.id=next_job.id RETURNING j.*`,
        [workerId, jobId ?? null],
      );
      return result.rows[0] ? mapJobRow(result.rows[0]) : null;
    }
    const jobs = await readJsonArray<SyncJobRecord>(jobsFile());
    const now = new Date().toISOString();
    let dirty = false;
    for (const j of jobs) {
      if (j.status === "running" && j.lockedAt && Date.parse(j.lockedAt) < Date.now() - STALE_LOCK_MINUTES * 60000) {
        j.status = j.attempts >= j.maxAttempts ? "dead" : "queued";
        j.lockedAt = j.lockedBy = null;
        j.lastError = "Worker lock expired";
        j.finishedAt = j.status === "dead" ? now : null;
        j.updatedAt = now;
        dirty = true;
      }
    }
    const due = jobs
      .filter((j) => j.status === "queued" && j.runAfter <= now && (!jobId || j.id === jobId))
      .sort((a, b) => a.runAfter.localeCompare(b.runAfter) || a.id - b.id)[0];
    if (due) {
      due.status = "running";
      due.attempts++;
      due.lockedAt = due.startedAt = due.updatedAt = now;
      due.lockedBy = workerId;
    }
    if (due || dirty) await writeJsonArray(jobsFile(), jobs);
    return due ?? null;
  });
}

// attempts is a fencing token even when the same worker ID reclaims an expired job.
const owned = "id=$1 AND locked_by=$2 AND attempts=$3 AND status='running'";
function ownerParams(job: SyncJobRecord) {
  return [job.id, job.lockedBy, job.attempts];
}
function current(jobs: SyncJobRecord[], job: SyncJobRecord) {
  return jobs.find(
    (j) => j.id === job.id && j.status === "running" && j.attempts === job.attempts && j.lockedBy === job.lockedBy,
  );
}

export async function renewSyncJob(job: SyncJobRecord): Promise<boolean> {
  return atomic(async (db) => {
    if (db)
      return (
        (await db.query("UPDATE sync_jobs SET locked_at=now(),updated_at=now() WHERE " + owned, ownerParams(job)))
          .rowCount === 1
      );
    const jobs = await readJsonArray<SyncJobRecord>(jobsFile());
    const latest = current(jobs, job);
    if (!latest) return false;
    latest.lockedAt = latest.updatedAt = new Date().toISOString();
    await writeJsonArray(jobsFile(), jobs);
    return true;
  });
}

export class LostClaim extends Error {
  constructor() {
    super("Sync job is no longer owned by this attempt");
  }
}

export async function settleSyncJob(job: SyncJobRecord, input: RunInput, retryable: boolean): Promise<SyncRunRecord> {
  const success = input.status === "succeeded";
  const retry = !success && retryable && job.attempts < job.maxAttempts;
  const status = success ? "succeeded" : retry ? "queued" : "dead";
  const delay = 60 * 2 ** (job.attempts - 1);
  const error = success ? null : (input.errorMessage?.slice(0, 1000) ?? "Import failed");
  const run = { ...input, jobId: job.id, sourceId: job.targetId };
  return atomic(async (db) => {
    if (db) {
      const updated = await db.query(
        `UPDATE sync_jobs SET status=$4, locked_at=NULL,locked_by=NULL,
        last_error=$5,updated_at=now(),finished_at=CASE WHEN $6 THEN NULL ELSE now() END,
        run_after=CASE WHEN $6 THEN now()+($7::int*interval '1 second') ELSE run_after END
        WHERE ${owned}`,
        [...ownerParams(job), status, error, retry, delay],
      );
      if (!updated.rowCount) throw new LostClaim();
      return recordSyncRun(run, db);
    }
    const jobs = await readJsonArray<SyncJobRecord>(jobsFile());
    const latest = current(jobs, job);
    if (!latest) throw new LostClaim();
    latest.status = status;
    latest.lockedAt = latest.lockedBy = null;
    latest.updatedAt = new Date().toISOString();
    latest.finishedAt = retry ? null : latest.updatedAt;
    latest.lastError = error;
    if (retry) latest.runAfter = new Date(Date.now() + delay * 1000).toISOString();
    const recorded = await recordSyncRun(run);
    await writeJsonArray(jobsFile(), jobs);
    return recorded;
  });
}

export async function getSyncJob(id: number): Promise<SyncJobRecord | null> {
  if (isDatabaseConfigured()) {
    const [row] = await query("SELECT * FROM sync_jobs WHERE id=$1", [id]);
    return row ? mapJobRow(row) : null;
  }
  return (await readJsonArray<SyncJobRecord>(jobsFile())).find((j) => j.id === id) ?? null;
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
          `SELECT * FROM sync_jobs ORDER BY (status IN ('queued','running')) DESC, created_at DESC, id DESC LIMIT $1`,
          [limit],
        );
    return rows.map(mapJobRow);
  }
  const jobs = await readJsonArray<SyncJobRecord>(jobsFile());
  const filtered = opts?.status ? jobs.filter((j) => j.status === opts.status) : jobs;
  return filtered.sort((a, b) => Number(active(b)) - Number(active(a))).slice(0, limit);
}

// ── Sync Runs (Audit History) ────────────────────────────────────────────────

type RunInput = {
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
};
async function recordSyncRun(input: RunInput, db?: PoolClient): Promise<SyncRunRecord> {
  const finishedAt = input.finishedAt ?? new Date().toISOString();
  const added = [...(input.columnsAdded ?? [])];
  const removed = [...(input.columnsRemoved ?? [])];

  if (db) {
    const res = await db.query(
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
      : await query<Record<string, unknown>>(`SELECT * FROM sync_runs ORDER BY started_at DESC, id DESC LIMIT $1`, [
          limit,
        ]);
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
