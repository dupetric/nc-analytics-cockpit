/**
 * Bulletproof Security & Functional Verification Suite for the ClickHouse 24.8 SQL Editor:
 *   npm run sql:check
 *
 * Verifies:
 *   1. Pure lexical SQL guard (SELECT/WITH allowlist, multi-statement, FORMAT/SETTINGS/OUTFILE, dangerous functions)
 *   2. Pure `<QuerySql sqlB64="..." />` MDX round-trip & publish validation guard
 *   3. Pure `sqlResultToCubeResult` charting adapter (mixed, KPI-only, text-only)
 *   4. Live ClickHouse 24.8 sandbox provisioning & per-scope isolation (employee vs teamlead vs admin)
 *   5. Direct ClickHouse engine-level attack probes bypassing the Node lexical guard
 *   6. Live Visual Builder "View SQL" (`inspectBuilderSqlForViewer`) + executable `curatedSql`
 *   7. Live `<QuerySql />` viewer-scoped resolution (`resolveReportSql`)
 */

import assert from "node:assert/strict";
import Module from "node:module";
import { loadEnvConfig } from "@next/env";

loadEnvConfig(process.cwd());

// Allow running Next.js `import "server-only"` modules in standalone `tsx` CLI checks
const origResolve = (Module as unknown as { _resolveFilename: (...args: unknown[]) => string })._resolveFilename;
(Module as unknown as { _resolveFilename: (...args: unknown[]) => string })._resolveFilename = function (
  request: unknown,
  ...rest: unknown[]
) {
  if (request === "server-only") return "node:path";
  return origResolve.call(this, request, ...rest);
};

import { sqlResultToCubeResult } from "../src/lib/sql/adapter";
import {
  encodeSqlBase64,
  querySqlErrors,
  sqlReportFromMdx,
  sqlReportToMdx,
  sqlResultKey,
  validateSqlQuery,
} from "../src/lib/sql/guard";
import type { SqlViewer } from "../src/lib/sql/sandbox";

const EMPLOYEE: SqlViewer = {
  sub: "test-employee",
  role: "employee",
  teams: ["basic"],
  memberships: [{ team: "basic", role: "employee" }],
};

const TEAMLEAD_BASIC: SqlViewer = {
  sub: "test-teamlead-basic",
  role: "employee",
  teams: ["basic", "technical"],
  memberships: [
    { team: "basic", role: "teamlead" },
    { team: "technical", role: "employee" },
  ],
};

const ADMIN: SqlViewer = {
  sub: "test-admin",
  role: "admin",
  teams: ["basic", "technical"],
  memberships: [],
};

function checkLexicalGuard(): void {
  // Valid SELECT & WITH queries (including keywords inside string literals & comments)
  const allowed = [
    "SELECT team, count() AS n FROM eingang GROUP BY team ORDER BY n DESC;",
    `-- monthly rollup
     WITH m AS (SELECT toStartOfMonth(erstellt) AS monat FROM eingang WHERE erstellt IS NOT NULL)
     SELECT monat, count() AS c FROM m GROUP BY monat ORDER BY monat`,
    `SELECT 'DROP TABLE FORMAT SETTINGS INTO OUTFILE' AS note, count() AS n FROM eingang /* safe comment */`,
    `SELECT team, countIf(queue = 'VPS') AS vps FROM eingang GROUP BY team`,
  ];
  for (const sql of allowed) {
    const res = validateSqlQuery(sql);
    assert.equal(res.ok, true, `Expected valid SQL to pass: ${sql} -> ${!res.ok ? res.error : ""}`);
  }

  // Blocked statements & injection vectors
  const blocked: Array<[string, string]> = [
    ["empty", "   "],
    ["DROP", "DROP TABLE eingang"],
    ["INSERT", "INSERT INTO eingang VALUES ('x')"],
    ["ALTER", "ALTER TABLE eingang DELETE WHERE 1=1"],
    ["SHOW", "SHOW TABLES"],
    ["DESCRIBE", "DESCRIBE eingang"],
    ["EXPLAIN", "EXPLAIN SELECT 1"],
    ["KILL", "KILL QUERY WHERE 1=1"],
    ["multi-stmt", "SELECT 1; SELECT 2"],
    ["multi-stmt-ddl", "SELECT 1; DROP TABLE eingang"],
    ["FORMAT injection", "SELECT team FROM eingang FORMAT CSV"],
    ["SETTINGS injection", "SELECT team FROM eingang SETTINGS max_execution_time = 999"],
    ["INTO OUTFILE", "SELECT team FROM eingang INTO OUTFILE '/tmp/leak.csv'"],
    ["url() SSRF", "SELECT * FROM url('http://169.254.169.254/latest/meta-data', 'RawBLOB')"],
    ["file() LFI", "SELECT * FROM file('/etc/passwd', 'LineAsString')"],
    ["s3() SSRF", "SELECT * FROM s3('https://bucket.s3.amazonaws.com/x.csv')"],
    ["remote()", "SELECT * FROM remote('127.0.0.1', analytics.src_beispiel_tickets)"],
    ["system.users", "SELECT * FROM system.users"],
    ["information_schema", "SELECT * FROM information_schema.tables"],
    ["sleep() DoS", "SELECT sleep(3)"],
    ["addressToSymbol", "SELECT addressToSymbol(0)"],
    ["unterminated string", "SELECT 'oops FROM eingang"],
    ["unterminated comment", "SELECT 1 /* unclosed"],
  ];

  for (const [label, sql] of blocked) {
    const res = validateSqlQuery(sql);
    assert.equal(res.ok, false, `Expected guard to block [${label}]: ${sql}`);
  }
  console.log(`  [PASS] Lexical SQL guard (${allowed.length} allowed, ${blocked.length} blocked)`);
}

function checkMdxRoundTripAndGuard(): void {
  const trickySql = `SELECT
  team,
  countIf(erstellt >= '2025-01-01' AND erstellt < '2026-01-01') AS anzahl_2025
FROM eingang
WHERE team != '' AND queue <> 'Spam' -- Umlaute: äöüß {braces}
GROUP BY team`;

  const mdx = sqlReportToMdx({
    sql: trickySql,
    chart: "bar",
    labels: true,
    axis: { title: "Tickets", min: 0, max: 5000 },
  });
  assert.ok(mdx.includes("<QuerySql "), "Expected <QuerySql /> tag");
  assert.equal(mdx.includes(trickySql), false, "Raw SQL characters should be Base64-encoded inside MDX");

  const parsed = sqlReportFromMdx(mdx);
  assert.ok(parsed, "Expected sqlReportFromMdx to parse serialized MDX");
  assert.equal(parsed.sql, trickySql);
  assert.equal(parsed.chart, "bar");
  assert.equal(parsed.labels, true);
  assert.deepEqual(parsed.axis, { title: "Tickets", min: 0, max: 5000 });
  assert.equal(querySqlErrors(mdx), null, "Expected valid <QuerySql /> to pass publish guard");

  const badMdx = `<QuerySql sqlB64="${encodeSqlBase64("DROP TABLE eingang")}" chart="table" />`;
  assert.ok(querySqlErrors(badMdx) !== null, "Expected unsafe <QuerySql /> to fail publish guard");

  console.log("  [PASS] <QuerySql /> UTF-8 Base64 MDX round-trip & publish guard");
}

function checkChartAdapter(): void {
  // 1. Mixed dimensions + numeric measures
  const mixed = sqlResultToCubeResult(
    [
      { name: "team", type: "String" },
      { name: "tickets", type: "UInt64" },
      { name: "avg_hours", type: "Nullable(Float64)" },
    ],
    [
      ["basic", "120", 4.25],
      ["technical", "80", 7.5],
    ],
    "Test SQL",
  );
  assert.equal(mixed.cubeId, "sql");
  assert.equal(mixed.rowFields.length, 1);
  assert.equal(mixed.rowFields[0]!.dimension, "team");
  assert.equal(mixed.columnMeta.length, 2);
  assert.equal(mixed.columnMeta[0]!.decimals, 0);
  assert.equal(mixed.columnMeta[1]!.decimals, 2);
  assert.deepEqual(mixed.rows[0]!.values, [120, 4.25]);
  assert.deepEqual(mixed.totals, [200, 11.75]);

  // 2. Single-row KPI numeric-only
  const kpi = sqlResultToCubeResult([{ name: "total", type: "UInt64" }], [["42"]]);
  assert.equal(kpi.rowFields.length, 0);
  assert.equal(kpi.rows.length, 1);
  assert.deepEqual(kpi.rows[0]!.values, [42]);

  // 3. Text-only fallback
  const textOnly = sqlResultToCubeResult(
    [
      { name: "team", type: "String" },
      { name: "queue", type: "String" },
    ],
    [["basic", "Domains"]],
  );
  assert.equal(textOnly.rowFields.length, 2);
  assert.equal(textOnly.columnMeta.length, 1);
  assert.equal(textOnly.rows[0]!.labels[1], "Domains");

  console.log("  [PASS] sqlResultToCubeResult charting adapter (mixed, KPI, text-only)");
}

async function checkLiveClickHouseSandbox(): Promise<void> {
  const { isClickHouseConfigured } = await import("../src/lib/db/clickhouse");
  const { executeSqlForViewer, MAX_SQL_RETURN_ROWS, resolveReportSql } = await import("../src/lib/sql/execute");
  const { inspectBuilderSqlForViewer } = await import("../src/lib/sql/inspect");
  const { ensureSqlSandboxForScope, listSqlSchemaForViewer, resolveSqlScope } = await import("../src/lib/sql/sandbox");

  if (!isClickHouseConfigured()) {
    throw new Error("CLICKHOUSE_URL is not configured; cannot run live ClickHouse sandbox verification!");
  }

  // ── 1. Schema & Scope Isolation ───────────────────────────────────────────
  const empSchema = await listSqlSchemaForViewer(EMPLOYEE);
  const tlSchema = await listSqlSchemaForViewer(TEAMLEAD_BASIC);
  const admSchema = await listSqlSchemaForViewer(ADMIN);

  assert.equal(empSchema.database, "analytics_sql");
  assert.equal(tlSchema.database, "analytics_sql_scope_basic");
  assert.equal(admSchema.database, "analytics_sql_admin");

  assert.ok(empSchema.views.some((v) => v.name === "eingang"), "Employee should see non-personal view eingang");
  assert.equal(
    empSchema.views.some((v) => v.name === "mitarbeiter"),
    false,
    "Employee must NOT see per-person view mitarbeiter",
  );
  assert.ok(
    tlSchema.views.some((v) => v.name === "mitarbeiter"),
    "Teamlead(basic) should see scoped mitarbeiter view",
  );
  assert.ok(
    admSchema.views.some((v) => v.name === "mitarbeiter"),
    "Admin should see full mitarbeiter view",
  );
  console.log(
    `  [PASS] Per-scope sandbox databases provisioned (${empSchema.views.length} / ${tlSchema.views.length} / ${admSchema.views.length} views)`,
  );

  // ── 2. Viewer-Scoped Execution (BetrVG Team Isolation) ───────────────────
  const empEingang = await executeSqlForViewer(
    EMPLOYEE,
    "SELECT team, count() AS n FROM eingang GROUP BY team ORDER BY team",
    { skipRateLimit: true },
  );
  assert.equal(empEingang.ok, true, `Employee eingang query failed: ${!empEingang.ok ? empEingang.error : ""}`);
  if (empEingang.ok) {
    assert.ok(empEingang.rows.length >= 2, "Non-personal eingang should show all teams");
  }

  // Employee MUST fail to query mitarbeiter
  const empMitarbeiter = await executeSqlForViewer(EMPLOYEE, "SELECT count() FROM mitarbeiter", {
    skipRateLimit: true,
  });
  assert.equal(empMitarbeiter.ok, false, "Employee MUST be blocked from reading mitarbeiter");

  // Teamlead(basic) MUST see ONLY 'basic' team in mitarbeiter
  const tlMitarbeiter = await executeSqlForViewer(
    TEAMLEAD_BASIC,
    "SELECT DISTINCT lowerUTF8(team) AS t FROM mitarbeiter ORDER BY t",
    { skipRateLimit: true },
  );
  assert.equal(tlMitarbeiter.ok, true, `Teamlead mitarbeiter query failed: ${!tlMitarbeiter.ok ? tlMitarbeiter.error : ""}`);
  if (tlMitarbeiter.ok) {
    const teams = tlMitarbeiter.rows.map((r) => String(r[0]));
    assert.deepEqual(teams, ["basic"], `Teamlead(basic) MUST ONLY see basic team in mitarbeiter, got: ${teams.join(",")}`);
  }

  // Teamlead(basic) trying to filter explicitly for technical in mitarbeiter gets 0 rows
  const tlProbeTech = await executeSqlForViewer(
    TEAMLEAD_BASIC,
    "SELECT count() AS n FROM mitarbeiter WHERE lowerUTF8(team) = 'technical'",
    { skipRateLimit: true },
  );
  assert.equal(tlProbeTech.ok, true);
  if (tlProbeTech.ok) {
    assert.equal(Number(tlProbeTech.rows[0]?.[0] ?? -1), 0, "Teamlead(basic) must see 0 technical rows in mitarbeiter");
  }

  // Admin sees ALL teams in mitarbeiter
  const admMitarbeiter = await executeSqlForViewer(
    ADMIN,
    "SELECT DISTINCT lowerUTF8(team) AS t FROM mitarbeiter ORDER BY t",
    { skipRateLimit: true },
  );
  assert.equal(admMitarbeiter.ok, true, `Admin mitarbeiter query failed: ${!admMitarbeiter.ok ? admMitarbeiter.error : ""}`);
  if (admMitarbeiter.ok) {
    const teams = admMitarbeiter.rows.map((r) => String(r[0]));
    assert.ok(teams.includes("basic") && teams.includes("technical"), `Admin should see both teams, got: ${teams.join(",")}`);
  }
  console.log("  [PASS] BetrVG per-person & team isolation verified across Employee, Teamlead(basic), and Admin");

  // ── 3. Direct ClickHouse Engine-Level Attack Probes (BYPASSING Node guard!) ─
  const empScope = resolveSqlScope(EMPLOYEE);
  const { client: rawSandboxClient } = await ensureSqlSandboxForScope(empScope);

  const engineAttacks: Array<[string, string]> = [
    ["DDL DROP", "DROP TABLE analytics.src_beispiel_tickets"],
    ["Direct raw base table", "SELECT * FROM analytics.src_beispiel_tickets LIMIT 1"],
    ["Cross-DB admin view", "SELECT * FROM analytics_sql_admin.mitarbeiter LIMIT 1"],
    ["Cross-DB teamlead view", "SELECT * FROM analytics_sql_scope_basic.mitarbeiter LIMIT 1"],
    ["system.users exfil", "SELECT * FROM system.users LIMIT 1"],
    ["system.processes exfil", "SELECT * FROM system.processes LIMIT 1"],
    ["SETTINGS override timeout", "SELECT 1 SETTINGS max_execution_time = 999"],
    ["SETTINGS override readonly", "SELECT 1 SETTINGS readonly = 0"],
    ["url() SSRF", "SELECT * FROM url('http://127.0.0.1:3000/api/health', 'RawBLOB')"],
    ["file() LFI", "SELECT * FROM file('/etc/passwd', 'LineAsString')"],
  ];

  for (const [label, query] of engineAttacks) {
    let rejected = false;
    try {
      const rs = await rawSandboxClient.query({ query, format: "JSONCompact" });
      await rs.json();
    } catch {
      rejected = true;
    }
    assert.equal(
      rejected,
      true,
      `SECURITY FAILURE: ClickHouse engine MUST reject raw sandbox attack [${label}]: ${query}`,
    );
  }

  // Result row cap enforcement inside ClickHouse (`max_result_rows = 5001`, `result_overflow_mode = 'break'`)
  const bigRes = await executeSqlForViewer(EMPLOYEE, "SELECT number FROM numbers(10000)", {
    skipRateLimit: true,
  });
  assert.equal(bigRes.ok, true, `numbers(10000) should break cleanly at 5001: ${!bigRes.ok ? bigRes.error : ""}`);
  if (bigRes.ok) {
    assert.equal(bigRes.rows.length, MAX_SQL_RETURN_ROWS, `Expected row cap of ${MAX_SQL_RETURN_ROWS}`);
    assert.equal(bigRes.truncated, true, "Expected truncated=true when query hits 5,001 rows");
  }
  console.log(`  [PASS] Direct ClickHouse engine security (${engineAttacks.length} attacks rejected + 5,000-row cap enforced)`);

  // ── 4. Visual Builder "View SQL" + Curated SQL Executability ──────────────
  const inspected = await inspectBuilderSqlForViewer(ADMIN, "eingang", {
    measures: ["eingang"],
    rows: ["Team"],
    columns: [],
    filters: [],
  });
  assert.equal(inspected.ok, true, `inspectBuilderSqlForViewer failed: ${!inspected.ok ? inspected.error : ""}`);
  if (inspected.ok) {
    assert.ok(inspected.compiledSql.includes("SELECT"), "compiledSql should contain SELECT");
    assert.ok(inspected.curatedSql.includes(`FROM ${inspected.viewName}`), "curatedSql should target curated view");
    assert.ok(inspected.curatedSql.includes(`GROUP BY team`), `Expected curatedSql to group by team, got:\n${inspected.curatedSql}`);
    const runCurated = await executeSqlForViewer(EMPLOYEE, inspected.curatedSql, { skipRateLimit: true });
    assert.equal(runCurated.ok, true, `Curated fork SQL should run cleanly: ${!runCurated.ok ? runCurated.error : ""}`);
    if (runCurated.ok) {
      assert.ok(runCurated.rows.length >= 2, `Curated fork SQL grouped by team should return >= 2 rows, got ${runCurated.rows.length}`);
    }
  }
  console.log("  [PASS] Visual Builder View SQL (`compiledSql` + executable `curatedSql` fork)");

  // ── 5. Server-side `<QuerySql />` Report Resolution ───────────────────────
  const reportSql = "SELECT team, count() AS tickets FROM eingang GROUP BY team ORDER BY team";
  const reportMdx = sqlReportToMdx({ sql: reportSql, chart: "bar" });
  const resolved = await resolveReportSql(EMPLOYEE, reportMdx);
  const key = sqlResultKey(encodeSqlBase64(reportSql));
  const ans = resolved[key];
  assert.ok(ans && ans.ok, "Expected resolveReportSql to produce CubeAnswer for <QuerySql />");
  if (ans && ans.ok) {
    assert.ok(ans.result.rows.length >= 2, "Expected live resolved rows in CubeAnswer");
  }
  console.log("  [PASS] Server-side `<QuerySql />` viewer-scoped resolution (`resolveReportSql`)");
}

async function main(): Promise<void> {
  console.log("Running ClickHouse 24.8 SQL Editor Security & Functional Suite...");
  checkLexicalGuard();
  checkMdxRoundTripAndGuard();
  checkChartAdapter();
  await checkLiveClickHouseSandbox();
  console.log("ALL SQL SANDBOX CHECKS PASSED.");
}

main().catch((err) => {
  console.error("SQL SANDBOX CHECK FAILED:", err);
  process.exit(1);
});
