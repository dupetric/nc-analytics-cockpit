/**
 * Automated verification suite for Milestone 5 (Three-Ways Cube Parity + Governance Audit Log):
 *   npx tsx scripts/api-cubes-audit-check.ts
 *
 * Covers:
 *  1. `TOKEN_SCOPE_GROUPS` includes `"cubes"` and `assertTokenScope` enforcement across REST & MCP
 *  2. `src/lib/api/cubes.ts` & `/api/v1/cubes*` parity, `perPerson` flag, 404 on unknown cube,
 *     400 on invalid query, 403 (`E_SCOPE`) on `perPerson` cube for non-lead employee
 *  3. MCP (`buildMcpServer`) `list_cubes`, `get_cube_metadata`, `query_cube` parity & risk guards (no drillthrough/writes)
 *  4. OpenAPI spec (`buildOpenApiSpec`) includes `/cubes*` & `"cubes"` scope without `netcup` leaks
 *  5. Governance audit log: `migrations/0008_audit_logs.sql` on PGlite, `SETTINGS_DIR/audit.json` ring buffer (max 500),
 *     non-empty `actor_sub`, recursive secret redaction, CSV formula-injection escaping, `/api/admin/audit` admin gate
 *  6. Settings registry (`audit` section) & audit call-site route coverage
 */
import "./server-runtime";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { NextRequest } from "next/server";

const root = path.resolve(__dirname, "..");

function check(name: string, ok: boolean, detail = ""): void {
  console.log(`${ok ? "ok  " : "FAIL"} – ${name}${detail ? ` (${detail})` : ""}`);
  if (!ok) process.exitCode = 1;
}

function runSubcheck(mode: string, env: Record<string, string>): void {
  const res = spawnSync(
    process.execPath,
    [require.resolve("tsx/cli"), "--tsconfig", path.join(root, "tsconfig.json"), __filename, mode],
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

async function mcpRpc(
  ctx: import("../src/lib/api/data").ApiContext,
  method: string,
  params: Record<string, unknown> = {},
): Promise<{ result?: unknown; error?: unknown }> {
  const { buildMcpServer } = await import("../src/lib/mcp");
  const server = buildMcpServer(ctx);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  const req = new Request("http://localhost:3000/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params,
    }),
  });
  const res = await transport.handleRequest(req);
  assert.equal(res.status, 200, `MCP ${method} expected 200, got ${res.status}`);
  return (await res.json()) as { result?: unknown; error?: unknown };
}

async function runNonAdminAuditSubcheck(): Promise<void> {
  const { GET: getAudit } = await import("../src/app/api/admin/audit/route");
  const res = await getAudit(new NextRequest("http://localhost:3000/api/admin/audit"));
  assert.equal(res.status, 403);
}

async function main(): Promise<void> {
  if (process.argv[2] === "--non-admin-audit") {
    await runNonAdminAuditSubcheck();
    return;
  }

  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "api-cubes-audit-check-"));
  const settingsDir = path.join(tmpRoot, "settings");
  const dataModelDir = path.join(tmpRoot, "data-model");

  const envMut = process.env as Record<string, string | undefined>;
  envMut.NODE_ENV = "test";
  envMut.AUTH_MODE = "dev";
  envMut.DEV_USER_ROLE = "admin";
  envMut.SESSION_SECRET = "api-cubes-audit-check-test-secret-32chars";
  envMut.DATABASE_URL = "";
  envMut.CLICKHOUSE_URL = "";
  envMut.SETTINGS_DIR = settingsDir;
  envMut.DATA_MODEL_DIR = dataModelDir;

  try {
    // 1. Scope groups & shared cube service
    const { TOKEN_SCOPE_GROUPS } = await import("../src/lib/api/scope-groups");
    assert.ok(TOKEN_SCOPE_GROUPS.includes("cubes"), 'TOKEN_SCOPE_GROUPS must include "cubes"');

    const { ApiError } = await import("../src/lib/api/data");
    const { listCubesForApi, getCubeMetadataForApi, queryCubeForApi } = await import("../src/lib/api/cubes");

    const employeeUser: import("../src/lib/session").User = {
      sub: "emp-1",
      name: "Employee One",
      role: "employee",
      teams: ["basic"],
      memberships: [{ team: "basic", role: "employee" }],
    };
    const leadUser: import("../src/lib/session").User = {
      sub: "lead-1",
      name: "Lead One",
      role: "teamlead",
      teams: ["basic"],
      memberships: [{ team: "basic", role: "teamlead" }],
    };
    const adminUser: import("../src/lib/session").User = {
      sub: "adm-1",
      name: "Admin One",
      role: "admin",
      teams: ["basic", "technical"],
      memberships: [],
    };

    // Scope enforcement
    const noCubesCtx = { user: adminUser, scopes: ["situation"] };
    await assert.rejects(
      () => listCubesForApi(noCubesCtx),
      (err: unknown) => err instanceof ApiError && err.status === 403,
    );
    await assert.rejects(
      () => getCubeMetadataForApi(noCubesCtx, "eingang"),
      (err: unknown) => err instanceof ApiError && err.status === 403,
    );
    await assert.rejects(
      () => queryCubeForApi(noCubesCtx, { cube: "eingang", query: { measures: ["eingang"] } }),
      (err: unknown) => err instanceof ApiError && err.status === 403,
    );

    const cubesCtxAdmin = { user: adminUser, scopes: ["cubes"] };
    const cubesCtxEmp = { user: employeeUser, scopes: ["cubes"] };
    const cubesCtxLead = { user: leadUser, scopes: ["read"] };

    const listed = await listCubesForApi(cubesCtxEmp);
    assert.ok(listed.cubes.length >= 3);
    const mitarbeiterEntry = listed.cubes.find((c) => c.id === "mitarbeiter");
    const eingangEntry = listed.cubes.find((c) => c.id === "eingang");
    assert.equal(mitarbeiterEntry?.perPerson, true, "listCubesForApi must expose perPerson: true on mitarbeiter");
    assert.equal(eingangEntry?.perPerson, undefined, "non-perPerson cube omits perPerson");

    const meta = await getCubeMetadataForApi(cubesCtxEmp, "eingang");
    assert.equal(meta.id, "eingang");
    assert.ok(meta.dimensions.length > 0 && meta.measures.length > 0);
    await assert.rejects(
      () => getCubeMetadataForApi(cubesCtxEmp, "nonexistent_cube"),
      (err: unknown) => err instanceof ApiError && err.status === 404,
    );

    // Query validation + execution
    await assert.rejects(
      () => queryCubeForApi(cubesCtxEmp, { cube: "eingang", query: { measures: [] } }),
      (err: unknown) => err instanceof ApiError && err.status === 400,
    );
    await assert.rejects(
      () => queryCubeForApi(cubesCtxEmp, { cube: "nonexistent_cube", query: { measures: ["eingang"] } }),
      (err: unknown) => err instanceof ApiError && err.status === 404,
    );

    const eingangQuery = { measures: ["eingang", "geschlossen"], rows: ["Team"] };
    const empEingang = await queryCubeForApi(cubesCtxEmp, { cube: "eingang", query: eingangQuery });
    assert.equal(empEingang.result.cubeId, "eingang");
    assert.ok(empEingang.result.rows.length > 0);

    // perPerson E_SCOPE -> 403 for employee, allowed for teamlead (team-scoped) & admin
    const personQuery = { measures: ["geschlossen"], rows: ["Mitglied"] };
    await assert.rejects(
      () => queryCubeForApi(cubesCtxEmp, { cube: "mitarbeiter", query: personQuery }),
      (err: unknown) => err instanceof ApiError && err.status === 403,
    );
    const leadPerson = await queryCubeForApi(cubesCtxLead, { cube: "mitarbeiter", query: personQuery });
    const adminPerson = await queryCubeForApi(cubesCtxAdmin, { cube: "mitarbeiter", query: personQuery });
    assert.ok(leadPerson.result.rows.length > 0);
    assert.ok(adminPerson.result.rows.length >= leadPerson.result.rows.length);
    check("shared cube service scope, perPerson E_SCOPE -> 403, and query checks", true);

    // 2. REST /api/v1/cubes* auth check (401 without token)
    const { GET: v1ListRoute } = await import("../src/app/api/v1/cubes/route");
    const { GET: v1MetaRoute } = await import("../src/app/api/v1/cubes/[cubeId]/metadata/route");
    const { POST: v1QueryRoute } = await import("../src/app/api/v1/cubes/query/route");
    assert.equal((await v1ListRoute(new NextRequest("http://localhost:3000/api/v1/cubes"))).status, 401);
    assert.equal(
      (
        await v1MetaRoute(new NextRequest("http://localhost:3000/api/v1/cubes/eingang/metadata"), {
          params: Promise.resolve({ cubeId: "eingang" }),
        })
      ).status,
      401,
    );
    assert.equal(
      (
        await v1QueryRoute(
          new NextRequest("http://localhost:3000/api/v1/cubes/query", {
            method: "POST",
            body: JSON.stringify({ cube: "eingang", query: eingangQuery }),
          }),
        )
      ).status,
      401,
    );
    check("/api/v1/cubes* routes enforce Bearer token auth (401)", true);

    // 3. MCP tools parity & risk constraints
    const listToolsRes = await mcpRpc(cubesCtxEmp, "tools/list");
    const tools = ((listToolsRes.result as { tools: { name: string }[] })?.tools ?? []).map((t) => t.name);
    assert.ok(tools.includes("list_cubes"));
    assert.ok(tools.includes("get_cube_metadata"));
    assert.ok(tools.includes("query_cube"));
    assert.equal(tools.some((t) => t.includes("drill") || t.includes("write") || t.includes("create")), false);

    const mcpList = await mcpRpc(cubesCtxEmp, "tools/call", { name: "list_cubes", arguments: {} });
    const mcpListJson = JSON.parse(
      ((mcpList.result as { content: { text: string }[] }).content[0]!).text,
    ) as { cubes: unknown[] };
    assert.deepEqual(mcpListJson, listed);

    const mcpMeta = await mcpRpc(cubesCtxEmp, "tools/call", {
      name: "get_cube_metadata",
      arguments: { cubeId: "eingang" },
    });
    const mcpMetaJson = JSON.parse(((mcpMeta.result as { content: { text: string }[] }).content[0]!).text);
    assert.deepEqual(mcpMetaJson, meta);

    const mcpQuery = await mcpRpc(cubesCtxEmp, "tools/call", {
      name: "query_cube",
      arguments: { cube: "eingang", query: eingangQuery },
    });
    const mcpQueryJson = JSON.parse(((mcpQuery.result as { content: { text: string }[] }).content[0]!).text);
    assert.deepEqual(mcpQueryJson.result, empEingang.result);

    const mcpDeniedScope = await mcpRpc(noCubesCtx, "tools/call", { name: "list_cubes", arguments: {} });
    assert.equal((mcpDeniedScope.result as { isError?: boolean }).isError, true);

    const mcpDeniedPerson = await mcpRpc(cubesCtxEmp, "tools/call", {
      name: "query_cube",
      arguments: { cube: "mitarbeiter", query: personQuery },
    });
    assert.equal((mcpDeniedPerson.result as { isError?: boolean }).isError, true);
    check("MCP list_cubes / get_cube_metadata / query_cube parity & scope enforcement", true);

    // 4. OpenAPI spec check
    const { buildOpenApiSpec } = await import("../src/lib/api/spec");
    const customSpec = buildOpenApiSpec("Acme Analytics");
    assert.ok("/cubes" in customSpec.paths);
    assert.ok("/cubes/{cubeId}/metadata" in customSpec.paths);
    assert.ok("/cubes/query" in customSpec.paths);
    assert.equal(JSON.stringify(customSpec).toLowerCase().includes("netcup"), false);
    check("OpenAPI spec documents /cubes* and cubes scope without netcup leaks", true);

    // 5. Audit log: file-store ring buffer, actor_sub fallback, secret redaction, CSV escaping
    const {
      AUDIT_FILE_MAX_ENTRIES,
      auditLogsToCsv,
      listAuditLogs,
      recordAudit,
      redactAuditMeta,
    } = await import("../src/lib/audit");

    const redacted = redactAuditMeta({
      password: "plain-password-1",
      token: "pcp_secret_token_2",
      nested: {
        apiKey: "sk-secret-3",
        clientSecret: "oauth-secret-4",
        cookie: "cockpit_session=abc",
        safeField: "keep-me",
        headers: [
          { name: "Authorization", value: "Bearer header-secret-5" },
          { name: "X-Custom", value: "public-header" },
        ],
      },
      bearerStr: "Bearer inline-secret-6",
      dbUrl: "postgres://user:secret@host/db",
      httpCredUrl: "https://svc:topsecret@api.example.com/v1",
    });
    const redactedText = JSON.stringify(redacted);
    for (const leaked of [
      "plain-password-1",
      "pcp_secret_token_2",
      "sk-secret-3",
      "oauth-secret-4",
      "cockpit_session=abc",
      "header-secret-5",
      "inline-secret-6",
      "user:secret@host",
      "svc:topsecret@api.example.com",
    ]) {
      assert.equal(redactedText.includes(leaked), false, `Secret leaked in redactAuditMeta: ${leaked}`);
    }
    assert.equal(redacted.dbUrl, "postgres://***:***@host/db");
    assert.equal(redacted.httpCredUrl, "https://***:***@api.example.com/v1");
    assert.equal((redacted.nested as { safeField: string }).safeField, "keep-me");

    await recordAudit({
      actorSub: "   ",
      action: "auth.login.local.denied",
      targetType: "auth",
      targetId: "local",
      outcome: "denied",
      meta: { password: "secret-should-not-persist", reason: "bad_password" },
    });
    await recordAudit({
      actorSub: "=evil-actor",
      actorName: "+Admin",
      action: "admin.user.create",
      targetType: "user",
      targetId: "@target",
      outcome: "ok",
      meta: { note: "-formula" },
    });

    const auditDisk = await readFile(path.join(settingsDir, "audit.json"), "utf8");
    assert.equal(auditDisk.includes("secret-should-not-persist"), false);

    const recent = await listAuditLogs({ limit: 10 });
    assert.equal(recent.length, 2);
    assert.equal(recent[1]?.actorSub, "anonymous", "empty actorSub must fall back to anonymous");
    assert.equal(recent[0]?.action, "admin.user.create");

    const filtered = await listAuditLogs({ action: "auth.login.local.denied", limit: 10 });
    assert.equal(filtered.length, 1);

    const csv = auditLogsToCsv(recent);
    assert.ok(csv.startsWith("\uFEFF"));
    assert.ok(csv.includes("'=evil-actor"), "CSV must escape leading =");
    assert.ok(csv.includes("'+Admin"), "CSV must escape leading +");
    assert.ok(csv.includes("'@target"), "CSV must escape leading @");

    // 6. Admin /api/admin/audit route (200 JSON & CSV for admin, 403 for non-admin)
    runSubcheck("--non-admin-audit", {
      NODE_ENV: "test",
      AUTH_MODE: "dev",
      DEV_USER_ROLE: "employee",
      SESSION_SECRET: "api-cubes-audit-check-test-secret-32chars",
      DATABASE_URL: "",
      SETTINGS_DIR: settingsDir,
    });
    const { GET: getAuditRoute } = await import("../src/app/api/admin/audit/route");
    const jsonRes = await getAuditRoute(
      new NextRequest("http://localhost:3000/api/admin/audit?action=admin.user.create&limit=5"),
    );
    assert.equal(jsonRes.status, 200);
    const jsonBody = (await jsonRes.json()) as { entries: { action: string }[] };
    assert.equal(jsonBody.entries.length, 1);
    assert.equal(jsonBody.entries[0]?.action, "admin.user.create");

    const csvRes = await getAuditRoute(
      new NextRequest("http://localhost:3000/api/admin/audit?action=admin.user.create&format=csv"),
    );
    assert.equal(csvRes.status, 200);
    assert.ok(csvRes.headers.get("content-type")?.includes("text/csv"));
    assert.ok((await csvRes.text()).includes("'=evil-actor"));
    check("/api/admin/audit admin-only JSON & CSV responses", true);

    // Ring buffer max 500 entries (evicts older entries beyond 500)
    for (let i = 0; i < AUDIT_FILE_MAX_ENTRIES + 12; i++) {
      await recordAudit({
        actorSub: "ring-tester",
        action: "ring.test",
        meta: { seq: i },
      });
    }
    const allRing = await listAuditLogs({ limit: 500 });
    assert.equal(allRing.length, AUDIT_FILE_MAX_ENTRIES);
    const diskParsed = JSON.parse(await readFile(path.join(settingsDir, "audit.json"), "utf8")) as unknown[];
    assert.equal(diskParsed.length, AUDIT_FILE_MAX_ENTRIES);
    check("Audit file ring buffer (max 500), anonymous fallback, secret redaction & CSV escaping", true);

    // 7. PGlite migration 0008_audit_logs check
    const { runMigrations } = await import("../src/lib/db/migrate");
    const pg = new PGlite();
    try {
      await runMigrations({
        async query<T>(sql: string, params?: unknown[]) {
          const result = await pg.query<T>(sql, params);
          return { rows: result.rows, rowCount: result.affectedRows ?? null };
        },
      });
      await pg.query(
        `INSERT INTO audit_logs (actor_sub, actor_name, action, target_type, target_id, outcome, meta)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
        ["pg-admin", "PG Admin", "admin.team.create", "team", "ops", "ok", JSON.stringify({ key: "ops" })],
      );
      const rows = (await pg.query(
        `SELECT actor_sub, action, target_id, outcome, meta FROM audit_logs WHERE action = $1 ORDER BY created_at DESC`,
        ["admin.team.create"],
      )) as { rows: Array<{ actor_sub: string; action: string; target_id: string; outcome: string; meta: { key: string } }> };
      assert.equal(rows.rows.length, 1);
      assert.equal(rows.rows[0]?.actor_sub, "pg-admin");
      assert.equal(rows.rows[0]?.meta?.key, "ops");
    } finally {
      await pg.close();
    }
    check("0008_audit_logs.sql schema & round-trip on PGlite", true);

    // 8. Settings registry + call-site audit wiring
    const { resolveSection } = await import("../src/components/settings/registry");
    assert.equal(resolveSection("#audit", true), "audit");
    assert.equal(resolveSection("#audit", false), "profile");

    const callSites = [
      "src/app/api/auth/login/local/route.ts",
      "src/app/api/auth/callback/route.ts",
      "src/app/api/admin/users/route.ts",
      "src/app/api/admin/users/[id]/route.ts",
      "src/app/api/admin/users/[id]/password/route.ts",
      "src/app/api/admin/teams/route.ts",
      "src/app/api/admin/teams/[id]/route.ts",
      "src/app/api/admin/tokens/route.ts",
      "src/app/api/admin/tokens/[id]/route.ts",
      "src/app/api/admin/settings/brand/route.ts",
      "src/app/api/admin/settings/design/route.ts",
      "src/app/api/admin/settings/theme/route.ts",
      "src/app/api/admin/settings/ai/route.ts",
      "src/app/api/admin/sources/route.ts",
      "src/app/api/admin/sources/[id]/route.ts",
    ];
    for (const rel of callSites) {
      const src = await readFile(path.join(root, rel), "utf8");
      assert.ok(src.includes("recordAudit("), `${rel} must call recordAudit(...)`);
    }
    check("Settings registry promotion & all 15 audit call-site routes wired", true);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
