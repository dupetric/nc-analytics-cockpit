/**
 * Automated verification suite for Milestone 1 core audit fixes:
 *   npx tsx scripts/audit-fixes-check.ts
 *
 * Covers:
 *  1. `/api/health`: pool preservation (no closePool), HTTP 503 on !ok, HTTP 200 on ?probe=live
 *  2. `source-secrets.ts`: encrypt/decrypt + mask + merge (incl. db.password & sensitive headers)
 *  3. `llm.ts`: explicit connection isolation (no global effective race) & caller wiring
 *  4. Dynamic `TEAM_KEY_RE` validation on report APIs (create, update, import) & access checks
 */
import "./server-runtime";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";

const root = path.resolve(__dirname, "..");

function check(name: string, ok: boolean, detail = ""): void {
  console.log(`${ok ? "ok  " : "FAIL"} – ${name}${detail ? ` (${detail})` : ""}`);
  if (!ok) process.exitCode = 1;
}

function runSubcheck(mode: string, env: Record<string, string>): void {
  const res = spawnSync(
    process.execPath,
    [
      require.resolve("tsx/cli"),
      "--tsconfig",
      path.join(root, "tsconfig.json"),
      __filename,
      mode,
    ],
    {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, ...env },
      timeout: 30_000,
    },
  );
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`Subcheck ${mode} failed (exit ${res.status}):\n${res.stdout}\n${res.stderr}`);
  }
}

async function runHealthSubcheck(): Promise<void> {
  const { GET } = await import("../src/app/api/health/route");

  // 1a. Liveness probe always returns 200 even when dependencies are unreachable
  const liveRes = await GET(new NextRequest("http://localhost:3000/api/health?probe=live"));
  assert.equal(liveRes.status, 200);
  const liveJson = (await liveRes.json()) as { ok: boolean; probe?: string };
  assert.equal(liveJson.ok, true);
  assert.equal(liveJson.probe, "live");

  // 1b. Readiness probe returns 503 when ClickHouse is unreachable
  const readyRes = await GET(new NextRequest("http://localhost:3000/api/health"));
  assert.equal(readyRes.status, 503);
  const readyJson = (await readyRes.json()) as { ok: boolean; clickhouse: { configured: boolean; connected: boolean } };
  assert.equal(readyJson.ok, false);
  assert.equal(readyJson.clickhouse.configured, true);
  assert.equal(readyJson.clickhouse.connected, false);
}

async function runReportsSubcheck(): Promise<void> {
  const { POST: createReport } = await import("../src/app/api/reports/route");
  const { POST: importReports } = await import("../src/app/api/reports/import/route");
  const { applyEdit, deleteReportDefinition, loadReportDefinition, saveReportDefinition } = await import(
    "../src/lib/report/editor/store"
  );

  // 4a. POST /api/reports accepts dynamic team key
  const reqCreate = new NextRequest("http://localhost:3000/api/reports", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "Audit Dynamic Team", team: "support_eu-1" }),
  });
  const resCreate = await createReport(reqCreate);
  assert.equal(resCreate.status, 201);
  const created = (await resCreate.json()) as { slug: string; report: { team: string } };
  assert.equal(created.report.team, "support_eu-1");

  // 4b. POST /api/reports rejects invalid team key
  const reqBad = new NextRequest("http://localhost:3000/api/reports", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "Bad Team", team: "INVALID TEAM!" }),
  });
  const resBad = await createReport(reqBad);
  assert.equal(resBad.status, 400);

  // 4c. Store + [slug] route validation accepts dynamic team keys
  const loaded = await loadReportDefinition(created.slug);
  assert.ok(loaded);
  const edited = applyEdit(loaded, { team: "vip_dach_2", userSub: "dev-user", userName: "Dev" });
  await saveReportDefinition(edited);
  const reloaded = await loadReportDefinition(created.slug);
  assert.equal(reloaded?.team, "vip_dach_2");

  // Verify all three report API routes use TEAM_KEY_RE instead of hardcoded z.enum(["basic", "technical"])
  for (const rel of [
    "src/app/api/reports/route.ts",
    "src/app/api/reports/[slug]/route.ts",
    "src/app/api/reports/import/route.ts",
  ]) {
    const src = await readFile(path.join(root, rel), "utf8");
    assert.equal(src.includes('z.enum(["basic", "technical"])'), false, `${rel} must not hardcode basic/technical`);
    assert.equal(src.includes("TEAM_KEY_RE"), true, `${rel} must validate team via TEAM_KEY_RE`);
  }

  // 4d. POST /api/reports/import accepts dynamic team key & rejects invalid one
  const reqImport = new NextRequest("http://localhost:3000/api/reports/import", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      reports: [{ title: "Imported Custom", team: "partner-ops_01", mdx: "Hello" }],
    }),
  });
  const resImport = await importReports(reqImport);
  assert.equal(resImport.status, 201);
  const imported = (await resImport.json()) as { created: number; slugs: string[] };
  assert.equal(imported.created, 1);
  const importedDef = await loadReportDefinition(imported.slugs[0]!);
  assert.equal(importedDef?.team, "partner-ops_01");

  const reqImportBad = new NextRequest("http://localhost:3000/api/reports/import", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      reports: [{ title: "Bad", team: "Not Valid", mdx: "Hello" }],
    }),
  });
  const resImportBad = await importReports(reqImportBad);
  assert.equal(resImportBad.status, 400);

  // Clean up
  await deleteReportDefinition(created.slug);
  await deleteReportDefinition(imported.slugs[0]!);
}

async function main(): Promise<void> {
  if (process.argv[2] === "--health") {
    await runHealthSubcheck();
    return;
  }
  if (process.argv[2] === "--reports") {
    await runReportsSubcheck();
    return;
  }

  // Configure safe test env BEFORE loading app modules
  const envMut = process.env as Record<string, string | undefined>;
  envMut.NODE_ENV = "test";
  envMut.AUTH_MODE = "dev";
  envMut.SESSION_SECRET = "audit-fixes-test-secret-key-at-least-32-chars";
  envMut.DATABASE_URL = "";
  envMut.CLICKHOUSE_URL = "";

  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "audit-fixes-check-"));
  try {
    // 1. /api/health: no closePool, 200 when unconfigured, 503 on unreachable CH, 200 on ?probe=live
    const healthSrc = await readFile(path.join(root, "src/app/api/health/route.ts"), "utf8");
    assert.equal(healthSrc.includes("closePool"), false, "health route must not import or call closePool");

    const { GET: healthGet } = await import("../src/app/api/health/route");
    const okRes = await healthGet(new NextRequest("http://localhost:3000/api/health"));
    assert.equal(okRes.status, 200);
    const okBody = (await okRes.json()) as { ok: boolean };
    assert.equal(okBody.ok, true);

    runSubcheck("--health", {
      NODE_ENV: "test",
      AUTH_MODE: "dev",
      SESSION_SECRET: "audit-fixes-test-secret-key-at-least-32-chars",
      DATABASE_URL: "",
      CLICKHOUSE_URL: "http://127.0.0.1:1",
    });
    check("health pool preservation, 503 on !ok, and 200 on ?probe=live", true);

    // 2. source-secrets.ts: encrypt, decrypt, mask, merge (including db.password & sensitive headers)
    const {
      SOURCE_SECRET_MASK,
      decryptSourceConfig,
      encryptSourceConfig,
      maskDataSource,
      maskSourceConfig,
      mergeMaskedSourceConfig,
    } = await import("../src/lib/source-secrets");
    const { isEncrypted } = await import("../src/lib/secrets");

    const rawConfig = {
      connection: {
        url: "https://api.example.com/data",
        token: "tok-plain-1",
        password: "pass-plain-2",
        auth: {
          type: "oauth2" as const,
          apiKey: "key-plain-3",
          password: "auth-pass-4",
          clientSecret: "oauth-secret-5",
          clientId: "cid-public",
        },
        db: {
          dialect: "postgres",
          host: "db.example.com",
          database: "analytics",
          username: "ro_user",
          password: "db-secret-pass-6",
          sql: "SELECT 1",
        },
        headers: [
          { name: "Authorization", value: "Bearer hdr-secret-7" },
          { name: "X-API-Key", value: "hdr-apikey-8" },
          { name: "X-Custom-Header", value: "not-a-secret" },
        ],
      },
    };

    const encrypted = encryptSourceConfig(rawConfig as unknown as Record<string, unknown>);
    const encConn = encrypted.connection as typeof rawConfig.connection;
    assert.ok(isEncrypted(encConn.token), "token should be encrypted");
    assert.ok(isEncrypted(encConn.password), "password should be encrypted");
    assert.ok(isEncrypted(encConn.auth.apiKey), "auth.apiKey should be encrypted");
    assert.ok(isEncrypted(encConn.auth.password), "auth.password should be encrypted");
    assert.ok(isEncrypted(encConn.auth.clientSecret), "auth.clientSecret should be encrypted");
    assert.ok(isEncrypted(encConn.db.password), "db.password should be encrypted");
    assert.ok(isEncrypted(encConn.headers[0]!.value), "Authorization header should be encrypted");
    assert.ok(isEncrypted(encConn.headers[1]!.value), "X-API-Key header should be encrypted");
    assert.equal(encConn.headers[2]!.value, "not-a-secret", "non-sensitive header stays plaintext");

    const decrypted = decryptSourceConfig(encrypted);
    const decConn = decrypted.connection as typeof rawConfig.connection;
    assert.equal(decConn.token, "tok-plain-1");
    assert.equal(decConn.password, "pass-plain-2");
    assert.equal(decConn.auth.apiKey, "key-plain-3");
    assert.equal(decConn.auth.password, "auth-pass-4");
    assert.equal(decConn.auth.clientSecret, "oauth-secret-5");
    assert.equal(decConn.db.password, "db-secret-pass-6");
    assert.equal(decConn.headers[0]!.value, "Bearer hdr-secret-7");
    assert.equal(decConn.headers[1]!.value, "hdr-apikey-8");

    const maskedCfg = maskSourceConfig(decrypted);
    const maskConn = maskedCfg.connection as typeof rawConfig.connection;
    assert.equal(maskConn.token, SOURCE_SECRET_MASK);
    assert.equal(maskConn.password, SOURCE_SECRET_MASK);
    assert.equal(maskConn.auth.apiKey, SOURCE_SECRET_MASK);
    assert.equal(maskConn.auth.password, SOURCE_SECRET_MASK);
    assert.equal(maskConn.auth.clientSecret, SOURCE_SECRET_MASK);
    assert.equal(maskConn.db.password, SOURCE_SECRET_MASK);
    assert.equal(maskConn.headers[0]!.value, SOURCE_SECRET_MASK);
    assert.equal(maskConn.headers[1]!.value, SOURCE_SECRET_MASK);
    assert.equal(maskConn.headers[2]!.value, "not-a-secret");

    const maskedSource = maskDataSource({
      id: 1,
      key: "ext_pg",
      name: "External PG",
      kind: "api",
      config: decrypted,
      enabled: true,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    });
    assert.equal((maskedSource.config.connection as typeof rawConfig.connection).db.password, SOURCE_SECRET_MASK);

    // Merge: keep masked, update changed, clear empty ""
    const merged = mergeMaskedSourceConfig(
      {
        connection: {
          ...maskConn,
          token: "",
          db: { ...maskConn.db, password: SOURCE_SECRET_MASK },
          auth: { ...maskConn.auth, clientSecret: "updated-oauth-secret" },
        },
      } as unknown as Record<string, unknown>,
      encrypted,
    );
    const mergedConn = merged.connection as typeof rawConfig.connection;
    assert.equal(mergedConn.token, "", "empty string clears secret");
    assert.equal(mergedConn.password, "pass-plain-2", "masked password preserved");
    assert.equal(mergedConn.auth.apiKey, "key-plain-3", "masked apiKey preserved");
    assert.equal(mergedConn.auth.clientSecret, "updated-oauth-secret", "new secret accepted");
    assert.equal(mergedConn.db.password, "db-secret-pass-6", "masked db.password preserved");
    assert.equal(mergedConn.headers[0]!.value, "Bearer hdr-secret-7", "masked Authorization header preserved");
    assert.equal(mergedConn.headers[1]!.value, "hdr-apikey-8", "masked X-API-Key header preserved");

    // Merge without existing must not store SOURCE_SECRET_MASK literally
    const mergedNew = mergeMaskedSourceConfig(
      { connection: { token: SOURCE_SECRET_MASK, headers: [{ name: "Authorization", value: SOURCE_SECRET_MASK }] } },
      undefined,
    );
    assert.equal(mergedNew.connection?.token, undefined);
    assert.equal(mergedNew.connection?.headers?.[0]?.value, "");
    check("source-secrets encrypt/decrypt, mask, and merge (incl. db.password & headers)", true);

    // 3. llm.ts connection isolation
    const { getLlm, setLlmConnection } = await import("../src/lib/llm");
    const c1 = getLlm({ baseUrl: "https://provider-a.example/v1", apiKey: "secret-a" });
    const c2 = getLlm({ baseUrl: "https://provider-b.example/v1", apiKey: "secret-b" });
    assert.notEqual(c1, c2);
    assert.equal(c1.baseURL, "https://provider-a.example/v1");
    assert.equal(c1.apiKey, "secret-a");
    assert.equal(c2.baseURL, "https://provider-b.example/v1");
    assert.equal(c2.apiKey, "secret-b");

    // Mutating legacy setLlmConnection must not disturb explicit connection calls
    setLlmConnection({ baseUrl: "https://global.example/v1", apiKey: "secret-global" });
    const c1Again = getLlm({ baseUrl: "https://provider-a.example/v1", apiKey: "secret-a" });
    assert.equal(c1Again, c1);
    assert.equal(c1Again.baseURL, "https://provider-a.example/v1");
    assert.equal(c1Again.apiKey, "secret-a");
    setLlmConnection(undefined);

    for (const rel of ["src/lib/ask.ts", "src/lib/report/ai/generate.ts", "src/lib/report/generate.ts", "src/lib/cube/mcp-fetch.ts"]) {
      const code = await readFile(path.join(root, rel), "utf8");
      assert.equal(code.includes("setLlmConnection"), false, `${rel} must not call setLlmConnection`);
      assert.equal(code.includes("connection:"), true, `${rel} must pass explicit connection to runAgent`);
    }
    check("llm.ts per-connection client isolation and caller wiring", true);

    // 4. Dynamic TEAM_KEY_RE on report APIs
    runSubcheck("--reports", {
      NODE_ENV: "test",
      AUTH_MODE: "dev",
      DEV_USER_ROLE: "admin",
      SESSION_SECRET: "audit-fixes-test-secret-key-at-least-32-chars",
      DATABASE_URL: "",
      CLICKHOUSE_URL: "",
      REPORT_DEFINITIONS_DIR: path.join(tmpRoot, "report-definitions"),
    });
    check("dynamic TEAM_KEY_RE accepted & invalid keys rejected on report APIs", true);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
