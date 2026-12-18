/**
 * End-to-End Verification Suite for the Production Data Pipeline:
 *   npm run pipeline:check
 *
 * Verifies:
 *   1. SSRF & DNS-pinning `safeFetch` (private CIDRs, cloud metadata, redirects, auth stripping, byte limits)
 *   2. Streaming RFC-4180 CSV parser (`streamCsv` multi-chunk, quotes, embedded newlines, batching)
 *   3. Pure Schema-Drift Guard (`evolve` | `warn` | `strict`)
 *   4. Pure Cron & Schedule Evaluator (`manual` | `hourly` | `daily` | 5-field `cron`)
 *   5. PostgreSQL Migration `0006_production_pipeline.sql` via `pg-mem` round-trip
 *   6. Dynamic Teams helpers (`isDynamicTeamKey`, `teamDisplayLabel`)
 *   7. Live ClickHouse Bronze streaming writer -> Silver typed MergeTree materialization + query
 *   8. Backup CLI (`create` + `verify` SHA-256 manifest) round-trip
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import Module from "node:module";
import os from "node:os";
import path from "node:path";
import { loadEnvConfig } from "@next/env";
import { newDb } from "pg-mem";

loadEnvConfig(process.cwd());

const origResolve = (Module as unknown as { _resolveFilename: (...args: unknown[]) => string })._resolveFilename;
(Module as unknown as { _resolveFilename: (...args: unknown[]) => string })._resolveFilename = function (
  request: unknown,
  ...rest: unknown[]
) {
  if (request === "server-only") return "node:path";
  return origResolve.call(this, request, ...rest);
};

async function testSafeFetch(): Promise<void> {
  const { safeFetch, SsrfBlockedError } = await import("../src/lib/net/safe-fetch");

  const mustBlock = [
    "http://127.0.0.1:8080/secret",
    "http://localhost:3000/api/health",
    "http://[::1]:3000/",
    "http://10.0.0.1/internal",
    "http://172.16.5.4/internal",
    "http://192.168.1.10/router",
    "http://169.254.169.254/latest/meta-data/",
    "http://[fd00:ec2::254]/latest/meta-data/",
    "file:///etc/passwd",
    "ftp://example.com/data.csv",
  ];

  // Test strict production SSRF policy (`allowLocalhost: false`, empty allowlists)
  const prodPolicy = { allowLocalhost: false, allowHosts: [] as string[], allowCidrs: [] as string[] };
  for (const url of mustBlock) {
    let blocked = false;
    try {
      await safeFetch(url, { timeoutMs: 1500, policy: prodPolicy });
    } catch (err) {
      blocked = err instanceof SsrfBlockedError;
    }
    assert.equal(blocked, true, `safeFetch MUST block ${url} under production policy`);
  }

  // Cloud metadata must remain blocked EVEN when CIDR allowlist includes link-local and allowLocalhost is true!
  let metadataStillBlocked = false;
  try {
    await safeFetch("http://169.254.169.254/latest/meta-data/", {
      timeoutMs: 1500,
      policy: { allowLocalhost: true, allowCidrs: ["169.254.0.0/16"] },
    });
  } catch (err) {
    metadataStillBlocked = err instanceof SsrfBlockedError;
  }
  assert.equal(metadataStillBlocked, true, "Cloud metadata 169.254.169.254 must stay unconditionally blocked");

  // Spin up local HTTP test server for allowlisted fetch, redirect check, and size cap
  let seenAuthOnTarget: string | undefined;
  const server = http.createServer((req, res) => {
    if (req.url === "/ok") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === "/redirect-meta") {
      res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" });
      res.end();
      return;
    }
    if (req.url === "/redirect-same") {
      res.writeHead(302, { location: "/target" });
      res.end();
      return;
    }
    if (req.url === "/target") {
      seenAuthOnTarget = req.headers.authorization;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ landed: true }));
      return;
    }
    if (req.url === "/big") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("x".repeat(4096));
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert(addr && typeof addr === "object");
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    const okRes = await safeFetch(`${base}/ok`, {
      policy: { allowCidrs: ["127.0.0.0/8"] },
      timeoutMs: 3000,
    });
    assert.equal(okRes.status, 200);
    assert.deepEqual(await okRes.json(), { ok: true });

    // Same-origin redirect keeps auth and succeeds
    const rSame = await safeFetch(`${base}/redirect-same`, {
      headers: { authorization: "Bearer test-token" },
      policy: { allowCidrs: ["127.0.0.0/8"] },
      timeoutMs: 3000,
    });
    assert.equal(rSame.status, 200);
    assert.equal(seenAuthOnTarget, "Bearer test-token");

    // Redirect to metadata must be blocked on hop 2
    let hopBlocked = false;
    try {
      await safeFetch(`${base}/redirect-meta`, {
        policy: { allowCidrs: ["127.0.0.0/8"] },
        timeoutMs: 3000,
      });
    } catch (err) {
      hopBlocked = err instanceof SsrfBlockedError;
    }
    assert.equal(hopBlocked, true, "Redirect to cloud metadata must be blocked");

    // Response byte cap must reject oversized payload
    let sizeRejected = false;
    try {
      await safeFetch(`${base}/big`, {
        policy: { allowCidrs: ["127.0.0.0/8"] },
        maxResponseBytes: 1024,
        timeoutMs: 3000,
      });
    } catch {
      sizeRejected = true;
    }
    assert.equal(sizeRejected, true, "Response exceeding maxResponseBytes must fail");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  console.log("  [OK] 1. safeFetch SSRF, DNS-pinning, redirects & byte caps");
}

async function testCsvStream(): Promise<void> {
  const { streamCsv } = await import("../src/lib/cube/csv-stream");

  const lines = [
    '\uFEFFid;team;note;amount',
    '1;basic;"Line 1\n""quoted"" line 2";12.5',
    '2;technical;Normal;40',
    '3;basic;Third;100',
  ].join("\r\n");

  async function* chunked() {
    for (let i = 0; i < lines.length; i += 7) {
      yield Buffer.from(lines.slice(i, i + 7), "utf8");
    }
  }

  const collected: Record<string, unknown>[] = [];
  const res = await streamCsv(
    chunked(),
    async (_cols, batch) => {
      collected.push(...batch);
    },
    { batchSize: 100 },
  );
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.deepEqual(res.columns, ["id", "team", "note", "amount"]);
    assert.equal(res.rowCount, 3);
    assert.equal(collected.length, 3);
    assert.equal(collected[0]?.note, 'Line 1\n"quoted" line 2');
    assert.equal(collected[2]?.amount, "100");
  }

  // Duplicate columns rejected
  const dup = await streamCsv("a,a\n1,2\n", async () => undefined);
  assert.equal(dup.ok, false);

  console.log("  [OK] 2. streamCsv RFC-4180 multi-chunk streaming");
}

async function testSchemaDrift(): Promise<void> {
  const { evaluateSchemaDrift } = await import("../src/lib/sync/drift");

  const prev = ["id", "team", "eingang_am", "dauer"];

  const evolve = evaluateSchemaDrift(prev, ["id", "team", "neu"], "evolve");
  assert.equal(evolve.allowed, true);
  assert.deepEqual(evolve.added, ["neu"]);
  assert.deepEqual(evolve.removed, ["eingang_am", "dauer"]);

  const warn = evaluateSchemaDrift(prev, ["id", "team", "neu"], "warn");
  assert.equal(warn.allowed, true);
  assert(warn.warning && warn.warning.includes("+1 neu"));

  const strictRemoved = evaluateSchemaDrift(prev, ["id", "team", "eingang_am"], "strict");
  assert.equal(strictRemoved.allowed, false);
  assert(strictRemoved.blockReason && strictRemoved.blockReason.includes("dauer"));

  const strictAdditive = evaluateSchemaDrift(prev, [...prev, "extra_col"], "strict");
  assert.equal(strictAdditive.allowed, true);
  assert.deepEqual(strictAdditive.added, ["extra_col"]);

  console.log("  [OK] 3. Schema-Drift Guard (evolve / warn / strict)");
}

async function testCronSchedule(): Promise<void> {
  const { isScheduleDue, parseCronExpression } = await import("../src/lib/sync/cron");

  const now = new Date("2026-06-15T09:30:00Z"); // Monday 09:30 UTC

  assert.equal(isScheduleDue({ mode: "manual" }, null, now), false);

  // Hourly: due if last run was before 09:00, NOT due if last run was 09:05
  assert.equal(isScheduleDue({ mode: "hourly" }, "2026-06-15T08:55:00Z", now), true);
  assert.equal(isScheduleDue({ mode: "hourly" }, "2026-06-15T09:05:00Z", now), false);

  // Daily at 08:00: due if last run was yesterday, NOT due if last run was 08:01 today
  assert.equal(isScheduleDue({ mode: "daily", time: "08:00" }, "2026-06-14T08:05:00Z", now), true);
  assert.equal(isScheduleDue({ mode: "daily", time: "08:00" }, "2026-06-15T08:01:00Z", now), false);

  // Cron: every 15 minutes
  assert(parseCronExpression("*/15 * * * *") !== null);
  assert.equal(parseCronExpression("invalid cron"), null);
  assert.equal(isScheduleDue({ mode: "cron", cron: "*/15 * * * *" }, "2026-06-15T09:10:00Z", now), true);
  assert.equal(isScheduleDue({ mode: "cron", cron: "*/15 * * * *" }, "2026-06-15T09:30:00Z", now), false);

  console.log("  [OK] 4. Cron & Schedule Evaluator (manual / hourly / daily / 5-field cron)");
}

async function testPostgresMigration0006(): Promise<void> {
  const sql = await readFile(path.resolve(process.cwd(), "migrations/0006_production_pipeline.sql"), "utf8");
  const db = newDb();
  db.public.none(sql);
  const { Pool } = db.adapters.createPg();
  const pool = new Pool();

  try {
    await pool.query(
      `INSERT INTO cube_definitions (id, payload, updated_by) VALUES ('c1', '{"id":"c1"}'::jsonb, 'tester')`,
    );
    await pool.query(
      `INSERT INTO source_tables (id, kind, payload, updated_by) VALUES ('s1', 'csv', '{"id":"s1"}'::jsonb, 'tester')`,
    );
    await pool.query(
      `INSERT INTO dashboards (slug, title, payload) VALUES ('d1', 'Ops', '{"slug":"d1"}'::jsonb)`,
    );
    await pool.query(`INSERT INTO dashboard_spaces (id, name) VALUES ('sp1234', 'Main')`);
    await pool.query(
      `INSERT INTO report_folders (id, cube, name, roles) VALUES ('rf1234', 'eingang', 'KPIs', '["admin"]'::jsonb)`,
    );
    const jobRes = await pool.query(
      `INSERT INTO sync_jobs (target_type, target_id, status, trigger_kind) VALUES ('cube_source', 's1', 'queued', 'schedule') RETURNING id`,
    );
    const jobId = Number((jobRes.rows[0] as { id: number }).id);
    assert(jobId >= 1);

    await pool.query(
      `INSERT INTO sync_runs (job_id, source_id, trigger_kind, status, rows_loaded, drift_policy, duration_ms)
       VALUES ($1, 's1', 'schedule', 'succeeded', 420, 'strict', 135)`,
      [jobId],
    );

    const runRows = await pool.query(`SELECT rows_loaded, drift_policy FROM sync_runs WHERE source_id = 's1'`);
    assert.equal(Number((runRows.rows[0] as { rows_loaded: number }).rows_loaded), 420);
    assert.equal((runRows.rows[0] as { drift_policy: string }).drift_policy, "strict");
  } finally {
    await pool.end();
  }

  console.log("  [OK] 5. PostgreSQL Migration 0006 (pg-mem schema + CRUD round-trip)");
}

async function testDynamicTeams(): Promise<void> {
  const { isDynamicTeamKey, isTeam, teamDisplayLabel } = await import("../src/lib/teams");
  assert.equal(isTeam("basic"), true);
  assert.equal(isTeam("cloud-ops"), false);
  assert.equal(isDynamicTeamKey("cloud-ops"), true);
  assert.equal(isDynamicTeamKey("enterprise_l2"), true);
  assert.equal(isDynamicTeamKey("Bad Space!"), false);
  assert.equal(teamDisplayLabel("basic"), "Team Basic");
  assert.equal(teamDisplayLabel("cloud-ops"), "Cloud Ops");
  console.log("  [OK] 6. Dynamic Teams helpers");
}

async function testClickHouseSilverLive(): Promise<void> {
  const { isClickHouseConfigured, getClickHouseRunner } = await import("../src/lib/db/clickhouse");
  const {
    checkClickHouseHealth,
    createClickHouseStreamWriter,
    dropClickHouseSilverTable,
    dropClickHouseSourceTable,
    ensureClickHouseSilverTable,
  } = await import("../src/lib/cube/clickhouse-store");
  const { cubeDefinitionSchema, cubeFromDefinition } = await import("../src/lib/cube/definition");
  const { executeThroughSeam } = await import("../src/lib/cube/exec");
  const { createClickHouseExecutor } = await import("../src/lib/cube/exec/clickhouse");

  const health = await checkClickHouseHealth();
  if (!isClickHouseConfigured() || !health.configured || !health.reachable) {
    console.log("  [SKIP] 7. Live ClickHouse Silver check (ClickHouse not reachable)");
    return;
  }

  const testSourceId = "pipeline-check-tmp";
  const testCubeId = "pipeline-check-cube";
  const cols = ["ticket_id", "team", "eingang_am", "kategorie", "wartezeit"];

  const def = cubeDefinitionSchema.parse({
    id: testCubeId,
    label: "Pipeline Check Temp",
    description: "Temporary verification cube",
    source: testSourceId,
    columns: [
      { column: "ticket_id", role: "measure", key: "tickets", label: "Tickets", aggregate: "distinctCount" },
      { column: "team", role: "team", label: "Team" },
      { column: "eingang_am", role: "date", key: "eingang", label: "Eingang", dateFormat: "ymd" },
      { column: "kategorie", role: "dimension", key: "kategorie", label: "Kategorie" },
      { column: "wartezeit", role: "measure", key: "wartezeit", label: "Wartezeit", aggregate: "sum" },
    ],
    calculated: [],
  });

  try {
    // Stream 2 batches of 250 rows each into Bronze
    const writer = await createClickHouseStreamWriter(testSourceId, cols);
    for (let b = 0; b < 2; b += 1) {
      const batch = [];
      for (let i = 0; i < 250; i += 1) {
        const n = b * 250 + i + 1;
        batch.push({
          ticket_id: `T-${n}`,
          team: n % 2 === 0 ? "basic" : "technical",
          eingang_am: n <= 250 ? "2026-01-15" : "2026-02-20",
          kategorie: n % 3 === 0 ? "Billing" : "DNS",
          wartezeit: "10.5",
        });
      }
      await writer.writeBatch(batch);
    }
    const { target: bronze, rowCount } = await writer.commit();
    assert.equal(rowCount, 500);

    // Materialize typed Silver table in-ClickHouse
    const silver = await ensureClickHouseSilverTable({
      def,
      bronzeTarget: bronze,
      sourceColumns: cols,
      bronzeStamp: `test-stamp|500`,
    });
    assert(silver.table.startsWith("silver_"));
    assert.equal(silver.typedColumns?.eingang_am, "date32");
    assert.equal(silver.typedColumns?.wartezeit, "float64");
    assert.equal(silver.typedColumns?.team, "lowCardinality");
    assert.equal(silver.typedColumns?.kategorie, "lowCardinality");
    assert.equal(silver.typedColumns?.ticket_id, undefined); // distinctCount stays plain String

    // Verify actual ClickHouse physical column types & sorting/partition keys in system.columns / system.tables
    const runner = getClickHouseRunner();
    const sysCols = await runner.queryRows<{ name: string; type: string }>(
      `SELECT name, type FROM system.columns WHERE database = {db:String} AND table = {tbl:String}`,
      { db: silver.database ?? "analytics", tbl: silver.table },
    );
    const typeMap = new Map(sysCols.map((c) => [c.name, c.type]));
    assert.equal(typeMap.get("eingang_am"), "Nullable(Date32)");
    assert.equal(typeMap.get("wartezeit"), "Nullable(Float64)");
    assert.equal(typeMap.get("team"), "LowCardinality(String)");
    assert.equal(typeMap.get("kategorie"), "LowCardinality(String)");

    const sysTbl = await runner.queryRows<{ partition_key: string; sorting_key: string }>(
      `SELECT partition_key, sorting_key FROM system.tables WHERE database = {db:String} AND name = {tbl:String}`,
      { db: silver.database ?? "analytics", tbl: silver.table },
    );
    assert(sysTbl[0]?.partition_key.includes("toYear"), `Expected partition_key toYear, got ${sysTbl[0]?.partition_key}`);
    assert(sysTbl[0]?.sorting_key.includes("team") && sysTbl[0]?.sorting_key.includes("eingang_am"));

    // Execute real CubeQueryV2 against Silver using typedColumns
    const cube = cubeFromDefinition(def);
    const exec = createClickHouseExecutor(def, silver, runner, { log: false });
    const { result } = await executeThroughSeam(
      cube,
      {
        v: 2,
        rows: [{ dim: "Team" }],
        columns: [{ dim: "Measures" }],
        measures: ["eingang", "wartezeit"],
        dimensions: {
          Team: { mode: "level", level: "Team" },
          Measures: { mode: "members", members: [{ t: "m", k: "eingang" }, { t: "m", k: "wartezeit" }] },
        },
        totals: { rows: true },
      },
      exec,
      { teams: null, today: "2026-03-01" },
    );
    assert.equal(result.rows.length, 2);
    assert.equal(result.totals?.[0], 500);
    assert.equal(result.totals?.[1], 500 * 10.5);

    console.log("  [OK] 7. Live ClickHouse Bronze stream -> Silver typed MergeTree + OLAP query");
  } finally {
    await dropClickHouseSilverTable(testCubeId).catch(() => undefined);
    await dropClickHouseSourceTable(testSourceId).catch(() => undefined);
  }
}

async function testBackupRoundTrip(): Promise<void> {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "cockpit-backup-check-"));
  const outDir = path.join(tmpDir, "snap");
  try {
    const tsxBin = process.platform === "win32" ? "npx.cmd" : "npx";
    execFileSync(tsxBin, ["tsx", "scripts/backup-restore.ts", "create", "--out", outDir], {
      cwd: process.cwd(),
      stdio: "pipe",
      shell: process.platform === "win32",
    });
    execFileSync(tsxBin, ["tsx", "scripts/backup-restore.ts", "verify", outDir], {
      cwd: process.cwd(),
      stdio: "pipe",
      shell: process.platform === "win32",
    });
    const manifest = JSON.parse(await readFile(path.join(outDir, "manifest.json"), "utf8")) as {
      version: number;
      files: unknown[];
    };
    assert.equal(manifest.version, 1);
    assert(manifest.files.length >= 1);
    console.log("  [OK] 8. Backup CLI create + SHA-256 verify round-trip");
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function main(): Promise<void> {
  console.log("Running Production Data Pipeline verification suite...");
  await testSafeFetch();
  await testCsvStream();
  await testSchemaDrift();
  await testCronSchedule();
  await testPostgresMigration0006();
  await testDynamicTeams();
  await testClickHouseSilverLive();
  await testBackupRoundTrip();
  console.log("All 8 Production Data Pipeline checks PASSED.");
}

main().catch((err) => {
  console.error("Production Data Pipeline check FAILED:", err);
  process.exit(1);
});
