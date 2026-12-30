/** No dotenv loading here. Only explicit, loopback test databases can run the integration suite. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "pg";
import { createClient } from "@clickhouse/client";
import { getConfig } from "../src/lib/config";
import { runMigrations } from "../src/lib/db/migrate";
import { mockSnapshot } from "../src/lib/report/mock-data";
import { encryptSecret } from "../src/lib/secrets";

const now = "2026-01-02T03:04:05.000Z";
const secret = "recovery-fixture-only-not-a-real-secret";
const base = { NODE_ENV: "test" as const, AUTH_MODE: "dev", SESSION_SECRET: secret };
const root = path.resolve(__dirname, "..");

function cli(cwd: string, args: string[], config: Record<string, string> = {}, failure = "") {
  const script =
    args[0] === "--worker" || args[0] === "--readback"
      ? "recovery-check.ts"
      : args[0] === "import"
        ? "import-project.ts"
        : "backup-restore.ts";
  const result = spawnSync(
    process.execPath,
    [
      require.resolve("tsx/cli"),
      "--tsconfig",
      path.join(root, "tsconfig.json"),
      path.join(__dirname, script),
      ...args.slice(script === "import-project.ts" ? 1 : 0),
    ],
    {
      cwd,
      encoding: "utf8",
      env: { ...base, ...config },
      timeout: 90000,
    },
  );
  if (result.error) throw result.error;
  const output = result.stdout + result.stderr;
  if (failure) {
    assert.equal(result.status, 1, output);
    assert.ok(output.includes(failure), output);
  } else assert.equal(result.status, 0, output);
  return output;
}

async function json(dir: string, name: string, value: unknown) {
  const file = path.join(dir, "data", name + ".json");
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(value));
}

async function fixture(dir: string) {
  await json(dir, "data-model/sources/tiny", {
    id: "tiny",
    label: "CSV",
    columns: ["qty"],
    rows: [{ qty: "1" }, { qty: "2" }],
    rowCount: 2,
    uploadedAt: now,
  });
  await json(dir, "data-model/cubes/tinycube", {
    id: "tinycube",
    label: "Demo",
    source: "tiny",
    columns: [{ column: "qty", key: "Qty", label: "Quantity", role: "dimension" }],
    rowCount: { key: "count", label: "Count" },
    calculated: [],
  });
  await json(dir, "report-folders", [
    { id: "folder1", name: "Restricted", cube: "tinycube", roles: ["teamlead"], createdAt: now },
  ]);
  await json(dir, "report-definitions/demo", {
    slug: "demo",
    title: "Demo",
    mdx: `<QueryCube cube="tinycube" spec='{"measures":["count"],"rows":["Qty"]}' chart="table" />`,
    revisions: [{ mdx: "Old", by: "author", at: now }],
    private: true,
    folder: "folder1",
    team: "basic",
    status: "published",
    createdAt: now,
    updatedAt: now,
    publishedAt: now,
    ownerSub: "oidc-author",
    ownerName: "Author",
    updatedBySub: "oidc-author",
  });
  await json(dir, "report-definitions/other", {
    slug: "other",
    title: "Other",
    mdx: "Draft",
    team: "cloud-ops",
    status: "draft",
    createdAt: now,
    updatedAt: now,
    ownerSub: "oidc-author",
    ownerName: "Author",
    updatedBySub: "oidc-author",
  });
  await json(dir, "dashboard-spaces", [{ id: "space1", name: "Ops", roles: ["teamlead"], createdAt: now }]);
  await json(dir, "dashboards/board", {
    slug: "board",
    title: "Board",
    tiles: [{ id: "tile1", report: "demo" }],
    space: "space1",
    createdAt: now,
    updatedAt: now,
  });
  await json(dir, "dashboards/home/" + "a".repeat(32), {
    v: 3,
    tiles: [{ id: "tile2", report: "demo" }],
    updatedAt: now,
  });
  await json(dir, "settings/design", { design: "anexia" });
  await json(dir, "data-sources/.next-id", { nextId: 13 });
  await json(dir, "data-sources/fixture", {
    id: 5,
    key: "fixture",
    name: "Fixture",
    kind: "api",
    enabled: false,
    createdAt: now,
    updatedAt: now,
    config: {},
  });
  await json(dir, "data-model/sync-jobs", [
    {
      id: 20,
      targetType: "cube_source",
      targetId: "tiny",
      triggerKind: "manual",
      status: "succeeded",
      requestedBy: null,
      options: {},
      attempts: 1,
      maxAttempts: 3,
      runAfter: now,
      lockedAt: null,
      lockedBy: null,
      startedAt: now,
      finishedAt: now,
      lastError: null,
      createdAt: now,
      updatedAt: now,
    },
  ]);
  await json(dir, "data-model/sync-runs", [
    {
      id: 21,
      jobId: 20,
      sourceId: "tiny",
      sourceKey: null,
      sourceLabel: "CSV",
      triggerKind: "manual",
      triggeredBy: null,
      status: "succeeded",
      rowsLoaded: 2,
      columnsAdded: ["qty"],
      columnsRemoved: [],
      driftPolicy: "strict",
      extractionMode: null,
      durationMs: 20,
      errorMessage: null,
      startedAt: now,
      finishedAt: now,
    },
  ]);
  await json(dir, "data-model/alerts-rules", [
    {
      id: 10,
      name: "Daily Fixture Digest",
      kind: "digest",
      enabled: true,
      reportSlug: "demo",
      schedule: { mode: "daily", time: "08:00" },
      condition: null,
      channel: { type: "webhook", format: "slack", url: "https://hooks.example.test/fixture" },
      ownerSub: "oidc-author",
      ownerName: "Author",
      lastEvaluatedAt: now,
      lastTriggeredAt: now,
      lastStatus: "sent",
      lastError: null,
      createdAt: now,
      updatedAt: now,
    },
  ]);
  await json(dir, "data-model/alerts-deliveries", [
    {
      id: 11,
      ruleId: 10,
      ruleName: "Daily Fixture Digest",
      kind: "digest",
      triggerKind: "schedule",
      status: "sent",
      measuredValue: 2,
      summary: "Daily Fixture Digest · 2",
      errorMessage: null,
      durationMs: 15,
      createdAt: now,
    },
  ]);
  const snapshot = mockSnapshot("basic");
  await json(dir, "reports/basic/latest", snapshot);
  await json(dir, "reports/basic/" + snapshot.generatedAt.slice(0, 10), snapshot);
}

async function compareFiles(from: string, to: string) {
  const files = await readdir(path.join(from, "data"), { recursive: true, withFileTypes: true });
  for (const f of files.filter((f) => f.isFile())) {
    const file = path.join(f.parentPath, f.name);
    assert.deepEqual(await readFile(path.join(to, path.relative(from, file))), await readFile(file));
  }
}

function testWorker(dir: string, config: Record<string, string> = {}) {
  console.log(cli(dir, ["--worker"], { ...config, OUTBOUND_ALLOW_HOSTS: "127.0.0.1" }).trim());
}

async function fileSuite(dir: string) {
  testWorker(dir);
  const from = path.join(dir, "file-source"),
    to = path.join(dir, "file-target"),
    out = path.join(dir, "bundle");
  await fixture(from);
  await mkdir(to);
  cli(from, ["create", "--out", out]);
  cli(to, ["verify", out]);
  cli(to, ["verify", out], { SESSION_SECRET: secret + "wrong" }, "encryption key");
  cli(to, ["restore", out], {}, "--confirm");
  cli(to, ["restore", out, "--confirm"]);
  await compareFiles(from, to);
  cli(to, ["--readback"]);
  cli(to, ["restore", out, "--confirm"], {}, "overwrite");
  const file = path.join(out, "manifest.json");
  const old = await readFile(file, "utf8");
  const bad = JSON.parse(old);
  bad.files["../unexpected.json"] = bad.files["sources@tiny.json"];
  for (const body of [JSON.stringify(bad), old]) {
    await writeFile(file, body);
    await writeFile(file + ".sha256", createHash("sha256").update(body).digest("hex"));
    if (body !== old) cli(to, ["verify", out], {}, "Unknown file store");
  }
  await appendFile(path.join(out, "sources@tiny.json"), " ");
  cli(to, ["restore", out, "--confirm"], {}, "Checksum mismatch");
  await appendFile(path.join(out, "manifest.json"), " ");
  cli(to, ["verify", out], {}, "Manifest checksum mismatch");
  console.log("File stores: exact round-trip, wrong key, overwrite and corruption guards passed");
}

async function integration(dir: string) {
  const c = getConfig();
  const url = new URL(c.DATABASE_URL!);
  assert.ok(["localhost", "127.0.0.1"].includes(url.hostname));
  assert.equal(url.pathname, "/cockpit_recovery_test");
  assert.ok(["localhost", "127.0.0.1"].includes(new URL(c.CLICKHOUSE_URL!).hostname));
  assert.equal(c.CLICKHOUSE_DATABASE, "cockpit_recovery_test");
  const prefix = "test_" + randomUUID().replace(/-/g, "");
  const ch = createClient({
    url: c.CLICKHOUSE_URL,
    database: c.CLICKHOUSE_DATABASE,
    username: c.CLICKHOUSE_USER,
    password: c.CLICKHOUSE_PASSWORD,
  });
  const table = "src_" + prefix;
  const a = new Client({ connectionString: url.href }),
    b = new Client({ connectionString: url.href });
  const from = path.join(dir, "pg-source"),
    to = path.join(dir, "pg-target"),
    out = path.join(dir, "pg-backup");
  await fixture(from);
  await mkdir(to);
  function config(schema: string) {
    const u = new URL(url);
    u.searchParams.set("options", "-csearch_path=" + schema);
    return {
      DATABASE_URL: u.href,
      CLICKHOUSE_URL: c.CLICKHOUSE_URL!,
      CLICKHOUSE_USER: c.CLICKHOUSE_USER!,
      CLICKHOUSE_PASSWORD: c.CLICKHOUSE_PASSWORD!,
      CLICKHOUSE_DATABASE: c.CLICKHOUSE_DATABASE,
      SESSION_SECRET: c.SESSION_SECRET,
      SECRETS_ENCRYPTION_KEY: c.SECRETS_ENCRYPTION_KEY ?? "",
    };
  }
  const input = config(prefix + "a"),
    output = config(prefix + "b");
  await a.connect();
  await b.connect();
  try {
    for (const [db, schema] of [
      [a, prefix + "a"],
      [b, prefix + "b"],
    ] as const) {
      await db.query("CREATE SCHEMA " + schema);
      await db.query("SET search_path TO " + schema);
    }
    const init = "0001_init.sql";
    await a.query(await readFile(path.join(root, "migrations", init), "utf8"));
    await a.query("CREATE TABLE _migrations (name text PRIMARY KEY, applied_at timestamptz DEFAULT now())");
    await a.query("INSERT INTO _migrations (name) VALUES ($1)", [init]);
    await a.query("INSERT INTO users (subject,teams,role) VALUES ('legacy','basic, technical','head_of_cs')");
    await runMigrations(a);
    await runMigrations(b);
    assert.deepEqual(await runMigrations(a), []);
    const { names } = await import("./recovery/postgres");
    const inventory = await a.query(
      "SELECT tablename FROM pg_tables WHERE schemaname=current_schema() AND tablename <> '_migrations'",
    );
    assert.deepEqual(inventory.rows.map((r) => r.tablename).sort(), [...names].sort());
    assert.deepEqual((await a.query("SELECT role FROM user_teams")).rows, [{ role: "head_of" }, { role: "head_of" }]);
    await a.query("INSERT INTO tokens(user_id,name,token_hash) VALUES(1,'test','test-hash')");
    const token = encryptSecret("synthetic-value");
    await ch.command({
      query: "CREATE TABLE " + table + " (_row_ord UInt64, value String) ENGINE=MergeTree ORDER BY _row_ord",
    });
    await ch.insert({
      table,
      format: "JSONEachRow",
      values: [
        { _row_ord: 0, value: "42" },
        { _row_ord: 1, value: "€\n😀" },
      ],
    });
    await json(from, "data-model/sources/test-" + prefix.slice(5), {
      id: "test-" + prefix.slice(5),
      label: "API",
      kind: "api",
      fetchedAt: now,
      columns: ["value"],
      rows: [],
      rowCount: 2,
      sourceKey: "fixture",
      connection: { token },
      clickhouse: { table, database: c.CLICKHOUSE_DATABASE, mode: "mergeTree" },
    });
    cli(from, ["import", "--dry-run"], input);
    assert.equal((await a.query("SELECT * FROM reports")).rowCount, 0);
    assert.equal((await a.query("SELECT is_called FROM reports_id_seq")).rows[0].is_called, false);
    await a.query("INSERT INTO settings (key,value) VALUES ('design','{\"design\":\"netcup\"}')");
    cli(from, ["import", "--confirm"], input, "Conflicting settings");
    assert.equal((await a.query("SELECT * FROM source_tables")).rowCount, 0);
    await a.query("DELETE FROM settings");
    cli(from, ["import", "--confirm"], input);
    assert.match(cli(from, ["import", "--confirm"], input), /"inserted":\{\}/);
    assert.equal((await a.query("SELECT nextval('data_sources_id_seq') n")).rows[0].n, "13");
    assert.equal((await a.query("SELECT * FROM snapshots")).rowCount, 1);
    assert.ok((await a.query("SELECT * FROM metric_daily")).rowCount);
    await a.query("INSERT INTO report_runs(report_id,team,generated_at,result) VALUES(1,'basic',now(),'{}')");
    await a.query(
      "INSERT INTO metric_hourly(team,metric,label,captured_at,value) VALUES ('basic','exact','test','2026-01-01T10:00:00.123456Z',9007199254740993.215)",
    );
    await a.query("INSERT INTO teams (key,name) VALUES ('cloud-ops','Cloud Ops')");
    cli(from, ["create", "--out", out], input);
    cli(to, ["restore", out, "--confirm"], output, "Unexpected ClickHouse table state");
    await ch.command({ query: "DROP TABLE " + table + " SYNC" });
    cli(from, ["create", "--out", path.join(dir, "incomplete")], input, "Unexpected ClickHouse table state");
    await b.query("INSERT INTO settings (key,value) VALUES ('keep','{}')");
    cli(to, ["restore", out, "--confirm"], output, "Target is not empty");
    assert.equal((await b.query("SELECT * FROM settings WHERE key='keep'")).rowCount, 1);
    await b.query("DELETE FROM settings");
    cli(to, ["restore", out, "--confirm"], output);
    await compareFiles(from, to);
    // Deliberately use an empty file store to exercise the DB without its JSON fallback.
    cli(dir, ["--readback"], { ...output, CLICKHOUSE_URL: "" });
    assert.equal((await b.query("SELECT nextval('data_sources_id_seq') n")).rows[0].n, "14");
    assert.equal(
      (await b.query("SELECT definition FROM reports WHERE slug='demo'")).rows[0].definition.ownerSub,
      "oidc-author",
    );
    assert.equal((await b.query("SELECT roles FROM report_folders")).rows[0].roles[0], "teamlead");
    assert.equal((await b.query("SELECT roles FROM dashboard_spaces")).rows[0].roles[0], "teamlead");
    assert.equal((await b.query("SELECT sub_hash FROM user_home_layouts")).rows[0].sub_hash, "a".repeat(32));
    assert.equal(
      (await b.query("SELECT payload FROM source_tables WHERE kind='api'")).rows[0].payload.connection.token,
      token,
    );
    assert.equal((await b.query("SELECT job_id FROM sync_runs")).rows[0].job_id, "20");
    assert.equal((await b.query("SELECT rule_id FROM alert_deliveries")).rows[0].rule_id, "10");
    assert.equal((await b.query("SELECT * FROM user_teams")).rowCount, 2);
    const exact = await b.query(
      "SELECT value::text AS value FROM metric_hourly WHERE captured_at='2026-01-01T10:00:00.123456Z'",
    );
    assert.equal(exact.rows[0].value, "9007199254740993.215");
    const rs = await ch.query({ query: "SELECT value FROM " + table + " ORDER BY _row_ord", format: "JSONEachRow" });
    assert.deepEqual(await rs.json(), [{ value: "42" }, { value: "€\n😀" }]);
    testWorker(dir, output);
    console.log("PostgreSQL and ClickHouse: upgrade, dry-run, rollback, replay, recovery and read-back passed");
  } finally {
    await ch.command({ query: "DROP TABLE IF EXISTS " + table + " SYNC" });
    await ch.close();
    for (const [db, schema] of [
      [a, prefix + "a"],
      [b, prefix + "b"],
    ] as const) {
      await db.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
      await db.end();
    }
  }
}

async function readback() {
  await import("./recovery/runtime");
  const { closePool } = await import("../src/lib/db/pool");
  try {
    const { loadReportDefinition } = await import("../src/lib/report/editor/store");
    const { loadDashboard } = await import("../src/lib/dashboard/store");
    const { boardTilesFor } = await import("../src/lib/dashboard/tiles");
    const { loadSpace, spaceOpenFor } = await import("../src/lib/dashboard/spaces");
    const board = await loadDashboard("board");
    assert.ok(board?.space);
    const loadedSpace = await loadSpace(board.space);
    assert.equal(loadedSpace?.name, "Ops");
    assert.deepEqual(loadedSpace?.roles, ["teamlead"]);
    assert.equal((await loadReportDefinition("demo"))?.revisions[0].mdx, "Old");
    assert.equal((await loadReportDefinition("other"))?.team, "cloud-ops");
    const owner: import("../src/lib/session").User = {
      sub: "oidc-author",
      name: "Author",
      role: "teamlead",
      teams: ["basic"],
      memberships: [{ team: "basic", role: "teamlead" }],
    };
    const [tile] = await boardTilesFor(owner, board.tiles);
    assert.ok(tile.result, tile.error ?? "Restored report unavailable");
    assert.deepEqual(
      tile.result.rows.map((r) => r.values[0]),
      [1, 1],
    );
    const [privateTile] = await boardTilesFor({ ...owner, sub: "other" }, board.tiles);
    assert.equal(privateTile.title, null);
    const [restricted] = await boardTilesFor({ ...owner, role: "employee", memberships: [] }, board.tiles);
    assert.equal(restricted.title, null);
    assert.equal(spaceOpenFor(owner, loadedSpace), true);
    assert.equal(spaceOpenFor({ role: "employee", memberships: [] }, loadedSpace), false);
    assert.equal(spaceOpenFor({ role: "admin", memberships: [] }, loadedSpace), true);
  } finally {
    await closePool();
  }
}

async function main() {
  if (process.argv.includes("--worker")) return (await import("./worker-check")).workerChecks();
  if (process.argv.includes("--readback")) return readback();
  const dir = await mkdtemp(path.join(os.tmpdir(), "cockpit-recovery-"));
  try {
    if (process.argv.includes("--postgres")) await integration(dir);
    else await fileSuite(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
