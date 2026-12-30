/**
 * Verification Suite for Milestone 4 — Direct External SQL DB Connector (`kind: "db"`):
 *   npx tsx scripts/sources-db-check.ts
 *
 * Verifies:
 *   1. `SOURCE_KINDS` & `isCubeFeedableSourceKind("db")`
 *   2. `validateDbSql` (SELECT/WITH allowlist, DML/DDL/multi-statement, PG dangerous functions & SELECT INTO)
 *   3. SSRF & DNS-pinning guard (`resolveAndPinHost` & `fetchDbSourceData` blocking private/loopback/metadata)
 *   4. `source-secrets.ts` encryption, decryption, masking & merge for `db.password`
 *   5. PostgreSQL read-only cursor streaming (`BEGIN TRANSACTION READ ONLY`, `SET LOCAL statement_timeout`,
 *      `NO SCROLL CURSOR`, batched `FETCH`, `maxRows` cap, `ROLLBACK`) against real embedded `PGlite`
 *   6. External ClickHouse connector over real local HTTP server (`readonly=1`, `compression: false`,
 *      `FORMAT JSONCompact`, `maxRows` cap, `onBatch` streaming)
 *   7. `sourceConnectionSchema` validation for `db` connections
 */
import "./server-runtime";
import assert from "node:assert/strict";
import http from "node:http";
import { loadEnvConfig } from "@next/env";
import { PGlite } from "@electric-sql/pglite";

loadEnvConfig(process.cwd());

// Provide minimal defaults if running in a clean env without .env.local
if (!process.env.SESSION_SECRET) {
  process.env.SESSION_SECRET = "test-session-secret-at-least-32-chars-long";
}
if (!process.env.APP_URL) {
  process.env.APP_URL = "http://localhost:3000";
}

async function main(): Promise<void> {
  const { SOURCE_KINDS, isCubeFeedableSourceKind } = await import("../src/lib/source-types");
  const { validateDbSql, resolveAndPinHost, executePostgresReadOnly, fetchDbSourceData } = await import(
    "../src/lib/cube/db-fetch"
  );
  const { fetchSourceData } = await import("../src/lib/cube/source-fetch");
  const {
    SOURCE_SECRET_MASK,
    encryptSourceConfig,
    decryptSourceConfig,
    maskDataSource,
    mergeMaskedSourceConfig,
  } = await import("../src/lib/source-secrets");
  const { sourceConnectionSchema } = await import("../src/lib/cube/definition-store");
  const { SsrfBlockedError } = await import("../src/lib/net/safe-fetch");

  // ── 1. SourceKind & Feedable check ──────────────────────────────────────
  assert.ok((SOURCE_KINDS as readonly string[]).includes("db"), "SOURCE_KINDS must include 'db'");
  assert.equal(isCubeFeedableSourceKind("db"), true, "isCubeFeedableSourceKind('db') must be true");
  console.log("  [OK] 1. SOURCE_KINDS & isCubeFeedableSourceKind('db')");

  // ── 2. SQL Guardrail checks ─────────────────────────────────────────────
  assert.equal(validateDbSql("SELECT id, team FROM tickets WHERE status = 'open'", "postgres").ok, true);
  assert.equal(
    validateDbSql("WITH cte AS (SELECT team, count(*) AS cnt FROM tickets GROUP BY team) SELECT * FROM cte;", "postgres").ok,
    true,
  );
  // Quoted column identifiers & string literals containing blocked words must still be allowed
  assert.equal(
    validateDbSql('SELECT "into", "update", \'pg_sleep(5)\' AS note FROM tickets', "postgres").ok,
    true,
  );
  // PG standard_conforming_strings=on: `\'` does not escape, and `E'...'` does escape
  assert.equal(validateDbSql("SELECT 'C:\\temp\\' AS p", "postgres").ok, true);
  assert.equal(validateDbSql("SELECT E'it\\'s ok' AS p", "postgres").ok, true);
  // Trailing semicolon before trailing comment must be cleanly stripped
  const trailingCommentCheck = validateDbSql("SELECT 1 AS ok; -- trailing comment", "postgres");
  assert.equal(trailingCommentCheck.ok, true);
  if (trailingCommentCheck.ok) {
    assert.equal(trailingCommentCheck.sql, "SELECT 1 AS ok");
  }

  const mustRejectPg = [
    "DROP TABLE tickets",
    "DELETE FROM tickets",
    "INSERT INTO tickets VALUES (1)",
    "UPDATE tickets SET team = 'a'",
    "WITH x AS (DELETE FROM tickets RETURNING *) SELECT * FROM x",
    "SELECT 1; SELECT 2",
    "SELECT pg_sleep(10)",
    "SELECT \"pg_sleep\"(1)",
    "SELECT pg_catalog.pg_sleep(1)",
    "SELECT pg_read_file('/etc/passwd')",
    "SELECT \"pg_read_file\"('/etc/passwd')",
    "SELECT pg_read_binary_file('/etc/passwd')",
    "SELECT pg_ls_dir('.')",
    "SELECT pg_ls_waldir()",
    "SELECT pg_ls_logdir()",
    "SELECT pg_ls_tmpdir()",
    "SELECT pg_ls_archive_statusdir()",
    "SELECT pg_stat_file('/etc/passwd')",
    "SELECT query_to_xml_and_xmlschema('SELECT 1', true, false, '')",
    "SELECT table_to_xml('tickets', true, false, '')",
    "SELECT cursor_to_xml('c', 1, true, false, '')",
    "SELECT * FROM pg_stat_activity",
    "SELECT * FROM \"pg_stat_activity\"",
    "SELECT * FROM pg_catalog.\"pg_authid\"",
    "SELECT * FROM dblink('host=evil', 'SELECT 1') AS t(a int)",
    "SELECT * FROM \"dblink\"('host=evil', 'SELECT 1') AS t(a int)",
    "SELECT dblink_exec('host=evil', 'DROP TABLE x')",
    "SELECT lo_import('/etc/passwd')",
    "SELECT lo_export(1234, '/tmp/out')",
    "SELECT * INTO leaked_table FROM tickets",
    "SELECT * FROM tickets INTO OUTFILE '/tmp/x'",
    "SELECT 'a\\' ; SELECT pg_sleep(1); -- '",
  ];
  for (const sql of mustRejectPg) {
    const res = validateDbSql(sql, "postgres");
    assert.equal(res.ok, false, `PostgreSQL guard MUST reject: ${sql}`);
  }

  const mustRejectCh = [
    "SELECT * FROM url('http://169.254.169.254/latest/meta-data/', 'JSON')",
    "SELECT * FROM `url`('http://169.254.169.254/latest/meta-data/', 'JSON')",
    "SELECT * FROM \"url\"('http://169.254.169.254/latest/meta-data/', 'JSON')",
    "SELECT * FROM file('/etc/passwd', 'CSV')",
    "SELECT * FROM system.tables",
    "SELECT * FROM \"system\".\"tables\"",
    "SELECT * FROM `system`.`tables`",
    "SELECT * FROM tickets FORMAT JSON",
    "SELECT * FROM tickets SETTINGS max_threads = 1",
    "SELECT sleep(3)",
    "SELECT \"sleep\"(3)",
  ];
  for (const sql of mustRejectCh) {
    const res = validateDbSql(sql, "clickhouse");
    assert.equal(res.ok, false, `ClickHouse guard MUST reject: ${sql}`);
  }
  console.log("  [OK] 2. validateDbSql guardrails (Postgres & ClickHouse)");

  // ── 3. SSRF & DNS-Pinning Guard ─────────────────────────────────────────
  const strictPolicy = { allowLocalhost: false, allowHosts: [] as string[], allowCidrs: [] as string[] };
  for (const blockedHost of [
    "127.0.0.1",
    "localhost",
    "::1",
    "0:0:0:0:0:0:0:1",
    "[0:0:0:0:0:0:0:1]",
    "0:0:0:0:0:0:0:0",
    "0:0:0:0:0:ffff:127.0.0.1",
    "0:0:0:0:0:ffff:169.254.169.254",
    "0:0:0:0:0:ffff:a9fe:a9fe",
    "10.0.0.1",
    "172.16.4.5",
    "192.168.1.50",
    "169.254.169.254",
    "fd00:ec2::254",
    "fd00:0ec2:0000:0000:0000:0000:0000:0254",
    "metadata.google.internal",
  ]) {
    let blocked = false;
    try {
      await resolveAndPinHost(blockedHost, strictPolicy);
    } catch (err) {
      blocked = err instanceof SsrfBlockedError;
    }
    assert.equal(blocked, true, `resolveAndPinHost MUST block ${blockedHost} under strict prod policy`);
  }

  // Metadata endpoints must stay blocked EVEN with permissive allowLocalhost + link-local CIDR
  for (const metaHost of [
    "169.254.169.254",
    "metadata.google.internal",
    "fd00:ec2::254",
    "fd00:0ec2:0000:0000:0000:0000:0000:0254",
    "0:0:0:0:0:ffff:169.254.169.254",
    "0:0:0:0:0:ffff:a9fe:a9fe",
  ]) {
    let metaBlocked = false;
    try {
      await resolveAndPinHost(metaHost, { allowLocalhost: true, allowCidrs: ["169.254.0.0/16"] });
    } catch (err) {
      metaBlocked = err instanceof SsrfBlockedError;
    }
    assert.equal(metaBlocked, true, `Metadata host ${metaHost} must stay unconditionally blocked`);
  }

  const ssrfFetchRes = await fetchDbSourceData(
    {
      dialect: "postgres",
      host: "169.254.169.254",
      database: "postgres",
      sql: "SELECT 1",
    },
    { policy: { allowLocalhost: true, allowCidrs: ["169.254.0.0/16"] } },
  );
  assert.equal(ssrfFetchRes.ok, false);
  assert.ok(ssrfFetchRes.error?.includes("SSRF-Schutz"));

  const pinnedLoopback = await resolveAndPinHost("127.0.0.1", { allowCidrs: ["127.0.0.0/8"] });
  assert.equal(pinnedLoopback.pinnedIp, "127.0.0.1");
  assert.equal(pinnedLoopback.family, 4);
  console.log("  [OK] 3. SSRF & DNS-pinning guard");

  // ── 4. Secret Encryption, Masking & Merge for db.password ───────────────
  const plainCfg = {
    connection: {
      db: {
        dialect: "postgres" as const,
        host: "db.example.com",
        port: 5432,
        database: "analytics",
        username: "ro_user",
        password: "super-secret-db-password",
        ssl: true,
        sql: "SELECT 1 AS ok",
      },
    },
  };
  const encrypted = encryptSourceConfig(plainCfg);
  assert.ok(encrypted.connection?.db?.password?.startsWith("enc:v1:"), "db.password must be encrypted at rest");
  assert.notEqual(encrypted.connection?.db?.password, "super-secret-db-password");

  const decrypted = decryptSourceConfig(encrypted);
  assert.equal(decrypted.connection?.db?.password, "super-secret-db-password");

  const masked = maskDataSource({
    id: 42,
    key: "pg-ext",
    name: "External PG",
    kind: "db",
    config: decrypted,
    enabled: true,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  assert.equal(masked.config.connection?.db?.password, SOURCE_SECRET_MASK);

  const mergedSame = mergeMaskedSourceConfig(
    { connection: { db: { ...plainCfg.connection.db, password: SOURCE_SECRET_MASK } } },
    encrypted,
  );
  assert.equal(mergedSame.connection?.db?.password, "super-secret-db-password");

  const mergedUpdated = mergeMaskedSourceConfig(
    { connection: { db: { ...plainCfg.connection.db, password: "rotated-password" } } },
    encrypted,
  );
  assert.equal(mergedUpdated.connection?.db?.password, "rotated-password");
  console.log("  [OK] 4. source-secrets.ts encryption, masking & merge for db.password");

  // ── 5. PostgreSQL Read-Only Cursor Streaming via Embedded PGlite ──────────
  const pg = new PGlite();
  try {
    await pg.exec(`
      CREATE TABLE ext_tickets (
        id integer PRIMARY KEY,
        team text NOT NULL,
        hours numeric NOT NULL,
        created_at date NOT NULL
      );
      INSERT INTO ext_tickets (id, team, hours, created_at)
      SELECT g, CASE WHEN g % 2 = 0 THEN 'technical' ELSE 'basic' END, g * 1.5, DATE '2026-12-01' + (g - 1)
      FROM generate_series(1, 12) AS g;
    `);

    const observedStatements: string[] = [];
    const makeClient = () => ({
      async query<R extends Record<string, unknown>>(sql: string) {
        observedStatements.push(sql);
        const r = await pg.query<R>(sql);
        return { rows: r.rows, fields: r.fields };
      },
      async end() {
        /* PGlite stays open across test cases */
      },
    });

    const batches: Array<{ count: number; fields: string[] }> = [];
    const streamRes = await executePostgresReadOnly(
      makeClient(),
      "SELECT id, team, hours, created_at FROM ext_tickets ORDER BY id ASC",
      {
        maxRows: 10,
        timeoutMs: 5_000,
        batchSize: 4,
        onBatch: async (rows, fields) => {
          batches.push({ count: rows.length, fields: [...fields] });
        },
      },
    );
    assert.equal(streamRes.ok, true, `PG cursor failed: ${streamRes.error}`);
    assert.equal(streamRes.rowCount, 10);
    assert.equal(streamRes.rows?.length, 0, "streaming mode must not buffer all rows in result.rows");
    assert.equal(streamRes.sample?.length, 5);
    assert.deepEqual(streamRes.fields, ["id", "team", "hours", "created_at"]);
    assert.deepEqual(
      batches.map((b) => b.count),
      [4, 4, 2],
      "cursor must fetch in bounded batches up to maxRows",
    );
    assert.equal(observedStatements[0], "BEGIN TRANSACTION READ ONLY");
    assert.equal(observedStatements[1], "SET LOCAL statement_timeout = 5000");
    assert.ok(observedStatements[2]?.startsWith("DECLARE cockpit_src NO SCROLL CURSOR FOR "));
    assert.equal(observedStatements[observedStatements.length - 1], "ROLLBACK");

    // Non-streaming preview cap check
    const previewRes = await executePostgresReadOnly(
      makeClient(),
      "SELECT id, team FROM ext_tickets ORDER BY id ASC",
      { maxRows: 5, timeoutMs: 5_000 },
    );
    assert.equal(previewRes.ok, true);
    assert.equal(previewRes.rows?.length, 5);
    assert.equal(previewRes.rows?.[0]?.id, "1");
    assert.equal(previewRes.rows?.[0]?.team, "basic");
  } finally {
    await pg.close();
  }
  console.log("  [OK] 5. PostgreSQL read-only cursor streaming via embedded PGlite");

  // ── 6. External ClickHouse Connector via Local HTTP Server ──────────────
  const chRequests: Array<{ query: Record<string, string>; body: string; auth?: string }> = [];
  const chServer = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const body = Buffer.concat(chunks).toString("utf8");
    const queryParams: Record<string, string> = {};
    reqUrl.searchParams.forEach((v, k) => {
      queryParams[k] = v;
    });
    chRequests.push({ query: queryParams, body, auth: req.headers.authorization });

    // Verify readonly=1 ClickHouse users won't fail due to enable_http_compression=1
    if ("enable_http_compression" in queryParams) {
      res.statusCode = 400;
      res.end("Code: 164. DB::Exception: Cannot modify 'enable_http_compression' setting in readonly mode.");
      return;
    }
    res.setHeader("content-type", "application/json; charset=UTF-8");
    res.end(
      JSON.stringify({
        meta: [
          { name: "team", type: "String" },
          { name: "tickets", type: "UInt64" },
        ],
        data: [
          ["technical", 42],
          ["basic", 19],
        ],
        rows: 2,
      }),
    );
  });

  await new Promise<void>((resolve) => chServer.listen(0, "127.0.0.1", resolve));
  const chAddr = chServer.address();
  assert(chAddr && typeof chAddr === "object");

  try {
    const chBatches: number[] = [];
    const chRes = await fetchSourceData(
      {
        db: {
          dialect: "clickhouse",
          host: "127.0.0.1",
          port: chAddr.port,
          database: "ext_analytics",
          username: "ro_ch",
          password: "ch-secret",
          ssl: false,
          sql: "SELECT team, count() AS tickets FROM tickets GROUP BY team",
          maxRows: 250,
        },
        timeoutMs: 8_000,
      },
      {
        mode: "preview",
        policy: { allowCidrs: ["127.0.0.0/8"] },
        onBatch: async (rows) => {
          chBatches.push(rows.length);
        },
      },
    );
    assert.equal(chRes.ok, true, `ClickHouse external fetch failed: ${chRes.error}`);
    assert.equal(chRes.rowCount, 2);
    assert.deepEqual(chRes.fields, ["team", "tickets"]);
    assert.deepEqual(chRes.sample, [
      { team: "technical", tickets: "42" },
      { team: "basic", tickets: "19" },
    ]);
    assert.deepEqual(chBatches, [2]);

    const captured = chRequests[0];
    assert.ok(captured);
    assert.equal(captured.query.readonly, "1", "ClickHouse query must set readonly=1");
    assert.equal(captured.query.database, "ext_analytics");
    assert.equal(captured.query.default_format, "JSONCompact", "must request default_format=JSONCompact");
    assert.equal(captured.query.enable_http_compression, undefined, "compression must be disabled for readonly users");
    assert.ok(captured.query.max_execution_time, "max_execution_time must be set");
    assert.ok(captured.body.includes("LIMIT 250"), "must apply bounded maxRows LIMIT");
  } finally {
    await new Promise<void>((resolve) => chServer.close(() => resolve()));
  }
  console.log("  [OK] 6. External ClickHouse connector (readonly=1, compression=false, JSONCompact)");

  // ── 7. sourceConnectionSchema validation ────────────────────────────────
  const schemaOk = sourceConnectionSchema.safeParse({
    db: {
      dialect: "postgres",
      host: "db.example.com",
      port: 5432,
      database: "analytics",
      username: "ro",
      password: "pw",
      ssl: true,
      sql: "SELECT 1 AS ok",
      maxRows: 1000,
    },
  });
  assert.equal(schemaOk.success, true, "sourceConnectionSchema must accept valid db config");
  console.log("  [OK] 7. sourceConnectionSchema validation for db config");

  console.log("ALLE DB-SOURCE-CHECKS BESTANDEN (M4 Direct External SQL DB Connector).");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
