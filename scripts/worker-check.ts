import "./server-runtime";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { getConfig } from "../src/lib/config";
import { getPool, closePool, isDatabaseConfigured } from "../src/lib/db/pool";
import { closeClickHouseClient, isClickHouseConfigured } from "../src/lib/db/clickhouse";
import { dropClickHouseSourceTable } from "../src/lib/cube/clickhouse-store";
import { saveApiSource, loadSourceTable } from "../src/lib/cube/definition-store";
import { createSource } from "../src/lib/sources";
import {
  claimNextSyncJob,
  enqueueSyncJob,
  getSyncJob,
  renewSyncJob,
  settleSyncJob,
  LostClaim,
  listSyncRuns,
  type SyncJobRecord,
} from "../src/lib/sync/queue";
import { processNextSyncJob } from "../src/lib/sync/runner";

async function expire(id: number) {
  if (isDatabaseConfigured()) {
    await getPool().query("UPDATE sync_jobs SET locked_at=now()-interval '16 minutes' WHERE id=$1", [id]);
  } else {
    const file = path.join(getConfig().DATA_MODEL_DIR, "sync-jobs.json");
    const jobs: SyncJobRecord[] = JSON.parse(await readFile(file, "utf8"));
    jobs.find((j) => j.id === id)!.lockedAt = new Date(0).toISOString();
    await writeFile(file, JSON.stringify(jobs));
  }
}

// Called only in the recovery harness's disposable directory and schema.
export async function workerChecks() {
  const targetId = "worker" + randomUUID().replaceAll("-", "");
  let drift = false;
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify(
        drift ? [{ qty: "9" }] : req.url === "/" ? [{ qty: "1" }, { qty: "2" }] : [{ qty: "3", late: "yes" }],
      ),
    );
  });
  try {
    const jobs = await Promise.all(Array.from({ length: 10 }, () => enqueueSyncJob({ targetId })));
    assert.equal(jobs.filter((j) => !j.deduplicated).length, 1);
    const id = jobs[0]!.job.id;
    assert.ok(jobs.every((j) => j.job.id === id));
    const owners = (await Promise.all(jobs.map(() => claimNextSyncJob("test", id)))).filter(Boolean);
    assert.equal(owners.length, 1);
    const first = owners[0]!;
    assert.ok(await renewSyncJob(first));
    await expire(id);
    const second = await claimNextSyncJob("test", id);
    assert.equal(second?.attempts, 2);
    assert.equal(await renewSyncJob(first), false);
    const run = {
      sourceId: targetId,
      status: "failed",
      triggerKind: "manual",
      rowsLoaded: 0,
      driftPolicy: "strict",
      durationMs: 1,
      startedAt: first.startedAt!,
    } as const;
    await assert.rejects(settleSyncJob(first, run, true), LostClaim);
    await settleSyncJob(second!, run, true);
    assert.equal((await getSyncJob(id))?.status, "queued");
    assert.equal(await claimNextSyncJob("test", id), null);
    assert.equal((await listSyncRuns({ sourceId: targetId })).length, 1);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const source = targetId + "api";
    await createSource({ key: source, name: "Worker", kind: "api", enabled: true, config: { schemaPolicy: "strict" } });
    await saveApiSource({
      id: source,
      label: "Test",
      sourceKey: source,
      columns: ["qty", "late"],
      rows: [{ qty: "0", late: "no" }],
      connection: {
        url: "http://127.0.0.1:" + addr.port + "/",
        format: "json",
        pagination: { mode: "page", limit: 2 },
      },
    });
    const execute = async () => processNextSyncJob("test", (await enqueueSyncJob({ targetId: source })).job.id);
    const imported = await execute();
    assert.equal(imported?.run.rowsLoaded, 3, JSON.stringify(imported?.run));
    assert.equal(imported?.run.status, "succeeded");
    assert.equal((await getSyncJob(imported!.job.id))?.status, "succeeded");
    drift = true;
    const blocked = await execute();
    assert.equal(blocked?.run.status, "drift_blocked");
    assert.equal((await getSyncJob(blocked!.job.id))?.status, "dead");
    assert.equal((await loadSourceTable(source))?.info.rowCount, 3);
    console.log("Worker concurrency, expiry, retry, pagination and strict drift passed");
  } finally {
    server.close();
    if (isClickHouseConfigured()) await dropClickHouseSourceTable(targetId + "api");
    await Promise.all([closePool(), closeClickHouseClient()]);
  }
}
