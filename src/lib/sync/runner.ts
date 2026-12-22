import "server-only";
import { isClickHouseConfigured } from "@/lib/db/clickhouse";
import {
  ensureClickHouseSilverTable,
  ensureClickHouseSource,
  invalidateClickHouseSilverCache,
} from "@/lib/cube/clickhouse-store";
import { listApiSources, listDefinitions, loadSourceTable, refreshApiSource } from "@/lib/cube/definition-store";
import { listSources } from "@/lib/sources";
import { invalidateSqlSandboxCache } from "@/lib/sql/sandbox";
import { latestSlot } from "./cron";
import {
  claimNextSyncJob,
  enqueueSyncJob,
  lastSyncTimestampForSource,
  LostClaim,
  renewSyncJob,
  settleSyncJob,
  type SyncJobRecord,
} from "./queue";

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
    const slot = latestSlot(saved.config.schedule, now);
    if (!slot || (lastRunAt && Date.parse(lastRunAt) >= slot.getTime())) continue;

    const { deduplicated } = await enqueueSyncJob({
      targetType: "cube_source",
      targetId: apiSrc.id,
      triggerKind: "schedule",
      scheduledSince: slot.toISOString(),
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

async function prepareSilver(sourceId: string, assertLease: () => Promise<void>) {
  invalidateClickHouseSilverCache();
  invalidateSqlSandboxCache();

  // Proactively materialize typed ClickHouse Silver tables for all cubes bound to this source
  if (isClickHouseConfigured()) {
    const [defs, table] = await Promise.all([listDefinitions(), loadSourceTable(sourceId)]);
    if (!table) throw new Error("Missing source after refresh");
    const stamp = `${table.info.asOf}|${table.info.rowCount}`;
    const bronzeTarget = await ensureClickHouseSource({
      sourceId: table.info.id,
      columns: table.info.columns,
      rowCount: table.info.rowCount,
      stamp,
      explicitTarget: table.info.clickhouse,
      loadRows: () => table.rows,
    });
    const affected = defs.filter((d) => d.source === sourceId);
    for (const def of affected) {
      await assertLease();
      await ensureClickHouseSilverTable({
        def,
        bronzeTarget,
        sourceColumns: table.info.columns,
        bronzeStamp: stamp,
        isExternalClickHouse: table.info.kind === "clickhouse",
      });
    }
  }
}

type Refresh = Awaited<ReturnType<typeof refreshApiSource>>;

async function execute(job: SyncJobRecord, assertLease: () => Promise<void>): Promise<Refresh> {
  const mode = job.options.forceMcpMode;
  if (job.triggerKind === "schedule") {
    const sources = await listSources();
    const saved = sources.find((s) => s.key === job.options.sourceKey);
    if (!saved?.enabled || !saved.config.schedule || saved.config.schedule.mode === "manual")
      return { ok: false, retryable: false, error: "Zeitplan oder Quelle wurde deaktiviert." };
  }
  return refreshApiSource(job.targetId, job.requestedBy ?? undefined, {
    forceMcpMode: mode === "llm" || mode === "recipe" ? mode : undefined,
    assertLease,
  });
}

/** Claim by ID for legacy synchronous requests. All paths share the same ownership checks. */
export async function processNextSyncJob(workerId: string, jobId?: number) {
  const job = await claimNextSyncJob(workerId, jobId);
  if (!job) return null;
  const start = Date.now();
  let lost = false;
  const assertLease = async () => {
    if (lost || !(await renewSyncJob(job))) {
      lost = true;
      throw new LostClaim();
    }
  };
  const timer = setInterval(() => {
    void assertLease().catch(() => {
      console.warn(JSON.stringify({ event: "sync.heartbeat.failed", jobId: job.id }));
    });
  }, 60_000);
  timer.unref();
  try {
    let result: Refresh;
    try {
      result = await execute(job, assertLease);
    } catch {
      result = { ok: false, error: "Import konnte nicht ausgeführt werden." };
    }
    let silverError: string | null = null;
    if (result.ok) {
      try {
        await prepareSilver(job.targetId, assertLease);
      } catch {
        silverError = "Quelldaten gespeichert, aber die Aktualisierung der Silver-Tabellen ist fehlgeschlagen.";
      }
    }
    const ok = result.ok && !silverError;
    const run = await settleSyncJob(
      job,
      {
        sourceId: job.targetId,
        sourceKey: result.sourceKey,
        sourceLabel: result.sourceLabel,
        triggerKind: job.triggerKind,
        triggeredBy: job.requestedBy ?? workerId,
        status: ok ? "succeeded" : !result.ok && result.driftBlocked ? "drift_blocked" : "failed",
        rowsLoaded: result.ok ? result.rowCount : 0,
        columnsAdded: result.added,
        columnsRemoved: result.removed,
        driftPolicy: result.driftPolicy ?? "evolve",
        extractionMode: result.ok ? result.extractionMode : null,
        durationMs: Date.now() - start,
        startedAt: job.startedAt ?? new Date(start).toISOString(),
        errorMessage: result.ok ? (silverError ?? result.driftWarning) : result.error,
      },
      !result.ok && !result.driftBlocked && result.retryable !== false,
    );
    // A post-publication failure must not silently trigger another external extraction.
    const response: Refresh = silverError ? { ok: false, error: silverError } : result;
    return { job, run, ok, result: response };
  } finally {
    clearInterval(timer);
  }
}
