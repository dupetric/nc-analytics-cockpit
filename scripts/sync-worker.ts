/**
 * Dedicated Background Sync Worker (`npm run worker`).
 *
 * Runs as an independent process alongside Next.js:
 *   1. Periodically evaluates scheduled DataSources (`hourly`, `daily`, 5-field `cron`)
 *      and enqueues due sync jobs into `sync_jobs` (PostgreSQL `FOR UPDATE SKIP LOCKED`
 *      or local JSON queue fallback).
 *   2. Claims and executes queued sync jobs with streaming Bronze ingestion,
 *      Schema-Drift enforcement, typed Silver materialization, and `sync_runs` logging.
 *
 * Flags:
 *   --once    Evaluate schedules, drain all currently due jobs, and exit (ideal for K8s CronJob).
 */
import Module from "node:module";
import os from "node:os";
import { loadEnvConfig } from "@next/env";

loadEnvConfig(process.cwd());

// Allow Next.js `import "server-only"` modules in standalone `tsx` worker process
const origResolve = (Module as unknown as { _resolveFilename: (...args: unknown[]) => string })._resolveFilename;
(Module as unknown as { _resolveFilename: (...args: unknown[]) => string })._resolveFilename = function (
  request: unknown,
  ...rest: unknown[]
) {
  if (request === "server-only") return "node:path";
  return origResolve.call(this, request, ...rest);
};

const runOnce = process.argv.includes("--once");
const workerId = `${os.hostname()}-${process.pid}`;
let stopping = false;

async function main(): Promise<void> {
  const [{ getConfig }, { closePool }, { enqueueDueScheduledSyncs, processNextSyncJob }] = await Promise.all([
    import("../src/lib/config"),
    import("../src/lib/db/pool"),
    import("../src/lib/sync/runner"),
  ]);

  const cfg = getConfig();
  const intervalMs = cfg.SYNC_WORKER_INTERVAL_MS;

  const tick = async (): Promise<void> => {
    const scheduled = await enqueueDueScheduledSyncs();
    if (scheduled.enqueued > 0) {
      console.info(
        JSON.stringify({
          event: "worker.schedule.enqueued",
          workerId,
          checked: scheduled.checked,
          enqueued: scheduled.enqueued,
          targets: scheduled.targets,
        }),
      );
    }

    let processed = 0;
    while (!stopping && processed < 25) {
      const res = await processNextSyncJob(workerId);
      if (!res) break;
      processed += 1;
      console.info(
        JSON.stringify({
          event: "worker.job.done",
          workerId,
          jobId: res.job.id,
          targetId: res.job.targetId,
          ok: res.ok,
          status: res.run.status,
          rows: res.run.rowsLoaded,
          durationMs: res.run.durationMs,
        }),
      );
    }
  };

  console.info(
    JSON.stringify({
      event: "worker.started",
      workerId,
      mode: runOnce ? "once" : "daemon",
      intervalMs,
    }),
  );

  process.on("SIGINT", () => {
    stopping = true;
  });
  process.on("SIGTERM", () => {
    stopping = true;
  });

  if (runOnce) {
    await tick();
    await closePool();
    return;
  }

  while (!stopping) {
    try {
      await tick();
    } catch (err) {
      console.error(
        JSON.stringify({
          event: "worker.tick.error",
          workerId,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
    if (stopping) break;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }

  console.info(JSON.stringify({ event: "worker.stopped", workerId }));
  await closePool();
}

main().catch((err) => {
  console.error(JSON.stringify({ event: "worker.fatal", error: err instanceof Error ? err.message : String(err) }));
  process.exit(1);
});
