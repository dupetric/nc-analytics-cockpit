import "server-only";
import { isClickHouseConfigured } from "@/lib/db/clickhouse";
import {
  ensureClickHouseSilverTable,
  ensureClickHouseSource,
  invalidateClickHouseSilverCache,
} from "@/lib/cube/clickhouse-store";
import {
  listApiSources,
  listDefinitions,
  loadSourceTable,
  refreshApiSource,
} from "@/lib/cube/definition-store";
import { listSources } from "@/lib/sources";
import type { SchemaDriftPolicy } from "@/lib/source-types";
import { invalidateSqlSandboxCache } from "@/lib/sql/sandbox";
import { isScheduleDue } from "./cron";
import {
  claimNextSyncJob,
  completeSyncJob,
  enqueueSyncJob,
  failSyncJob,
  lastSyncTimestampForSource,
  recordSyncRun,
  type SyncJobRecord,
  type SyncRunRecord,
  type SyncTriggerKind,
} from "./queue";

/**
 * Unified Sync Runner & Scheduler Engine.
 *
 * Used by BOTH:
 *   - Interactive HTTP refresh (`POST /api/data/cubes/[id]/refresh`)
 *   - Dedicated background worker (`scripts/sync-worker.ts` / `npm run worker`)
 *
 * Guarantees every refresh enforces `schemaPolicy`, streams into ClickHouse Bronze,
 * pre-materializes dependent typed Silver tables, invalidates SQL Sandbox views, and
 * persists an immutable `sync_runs` audit entry.
 */

export async function runCubeSourceSync(opts: {
  sourceId: string;
  triggerKind: SyncTriggerKind;
  triggeredBy?: string | null;
  jobId?: number | null;
  forceMcpMode?: "llm" | "recipe";
  schemaPolicy?: SchemaDriftPolicy;
}): Promise<{
  result: Awaited<ReturnType<typeof refreshApiSource>>;
  run: SyncRunRecord;
}> {
  const startedAt = new Date().toISOString();
  const t0 = Date.now();

  const result = await refreshApiSource(opts.sourceId, opts.triggeredBy ?? undefined, {
    ...(opts.forceMcpMode ? { forceMcpMode: opts.forceMcpMode } : {}),
    ...(opts.schemaPolicy ? { schemaPolicy: opts.schemaPolicy } : {}),
  });

  if (result.ok) {
    invalidateClickHouseSilverCache();
    invalidateSqlSandboxCache();

    // Proactively materialize typed ClickHouse Silver tables for all cubes bound to this source
    if (isClickHouseConfigured()) {
      try {
        const [defs, table] = await Promise.all([listDefinitions(), loadSourceTable(opts.sourceId)]);
        if (table) {
          const stamp = `${table.info.asOf}|${table.info.rowCount}`;
          const bronzeTarget = await ensureClickHouseSource({
            sourceId: table.info.id,
            columns: table.info.columns,
            rowCount: table.info.rowCount,
            stamp,
            explicitTarget: table.info.clickhouse,
            loadRows: () => table.rows,
          });
          const affected = defs.filter((d) => d.source === opts.sourceId);
          for (const def of affected) {
            await ensureClickHouseSilverTable({
              def,
              bronzeTarget,
              sourceColumns: table.info.columns,
              bronzeStamp: stamp,
              isExternalClickHouse: table.info.kind === "clickhouse",
            });
          }
        }
      } catch (err) {
        console.warn(
          JSON.stringify({
            event: "sync.silver.prematerialize_warn",
            sourceId: opts.sourceId,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      }
    }

    const durationMs = Date.now() - t0;
    const run = await recordSyncRun({
      jobId: opts.jobId ?? null,
      sourceId: opts.sourceId,
      sourceKey: result.sourceKey ?? null,
      sourceLabel: result.sourceLabel,
      triggerKind: opts.triggerKind,
      triggeredBy: opts.triggeredBy ?? null,
      status: "succeeded",
      rowsLoaded: result.rowCount,
      columnsAdded: result.added,
      columnsRemoved: result.removed,
      driftPolicy: result.driftPolicy,
      extractionMode: result.extractionMode ?? null,
      durationMs,
      errorMessage: result.driftWarning ?? null,
      startedAt,
      finishedAt: new Date().toISOString(),
    });

    console.info(
      JSON.stringify({
        event: "sync.run.succeeded",
        sourceId: opts.sourceId,
        trigger: opts.triggerKind,
        rows: result.rowCount,
        added: result.added.length,
        removed: result.removed.length,
        driftPolicy: result.driftPolicy,
        durationMs,
      }),
    );

    return { result, run };
  }

  const durationMs = Date.now() - t0;
  const run = await recordSyncRun({
    jobId: opts.jobId ?? null,
    sourceId: opts.sourceId,
    sourceKey: result.sourceKey ?? null,
    sourceLabel: result.sourceLabel ?? null,
    triggerKind: opts.triggerKind,
    triggeredBy: opts.triggeredBy ?? null,
    status: result.driftBlocked ? "drift_blocked" : "failed",
    rowsLoaded: 0,
    columnsAdded: result.added ?? [],
    columnsRemoved: result.removed ?? [],
    driftPolicy: result.driftPolicy ?? "evolve",
    extractionMode: null,
    durationMs,
    errorMessage: result.error,
    startedAt,
    finishedAt: new Date().toISOString(),
  });

  console.warn(
    JSON.stringify({
      event: result.driftBlocked ? "sync.run.drift_blocked" : "sync.run.failed",
      sourceId: opts.sourceId,
      trigger: opts.triggerKind,
      error: result.error,
      durationMs,
    }),
  );

  return { result, run };
}

/**
 * Evaluates all enabled saved sources with non-manual schedules and enqueues jobs
 * for linked cube tables whose schedule slot is due.
 */
export async function enqueueDueScheduledSyncs(now: Date = new Date()): Promise<{
  checked: number;
  enqueued: number;
  targets: string[];
}> {
  const [savedSources, apiSources] = await Promise.all([listSources(), listApiSources()]);
  const enabledScheduled = new Map(
    savedSources
      .filter((s) => s.enabled && s.config.schedule && s.config.schedule.mode !== "manual")
      .map((s) => [s.key, s]),
  );

  let checked = 0;
  let enqueued = 0;
  const targets: string[] = [];

  for (const apiSrc of apiSources) {
    if (!apiSrc.sourceKey) continue;
    const saved = enabledScheduled.get(apiSrc.sourceKey);
    if (!saved) continue;
    checked += 1;

    const lastRunAt = (await lastSyncTimestampForSource(apiSrc.id)) ?? apiSrc.fetchedAt;
    if (!isScheduleDue(saved.config.schedule, lastRunAt, now)) continue;

    const { deduplicated } = await enqueueSyncJob({
      targetType: "cube_source",
      targetId: apiSrc.id,
      triggerKind: "schedule",
      requestedBy: "scheduler",
      options: { sourceKey: saved.key },
    });
    if (!deduplicated) {
      enqueued += 1;
      targets.push(apiSrc.id);
    }
  }

  return { checked, enqueued, targets };
}

/** Claims and processes one queued sync job (if any). Returns null when queue is empty. */
export async function processNextSyncJob(workerId: string): Promise<{
  job: SyncJobRecord;
  run: SyncRunRecord;
  ok: boolean;
} | null> {
  const job = await claimNextSyncJob(workerId);
  if (!job) return null;

  const forceMcpMode =
    job.options.forceMcpMode === "llm" || job.options.forceMcpMode === "recipe"
      ? job.options.forceMcpMode
      : undefined;

  try {
    const { result, run } = await runCubeSourceSync({
      sourceId: job.targetId,
      triggerKind: job.triggerKind,
      triggeredBy: job.requestedBy ?? workerId,
      jobId: job.id,
      ...(forceMcpMode ? { forceMcpMode } : {}),
    });

    if (result.ok) {
      await completeSyncJob(job.id);
      return { job, run, ok: true };
    }

    await failSyncJob(job.id, result.error, !result.driftBlocked);
    return { job, run, ok: false };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await failSyncJob(job.id, msg, true);
    const run = await recordSyncRun({
      jobId: job.id,
      sourceId: job.targetId,
      triggerKind: job.triggerKind,
      triggeredBy: job.requestedBy ?? workerId,
      status: "failed",
      rowsLoaded: 0,
      driftPolicy: "evolve",
      durationMs: 0,
      errorMessage: msg,
      startedAt: new Date().toISOString(),
    });
    return { job, run, ok: false };
  }
}
