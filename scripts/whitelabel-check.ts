/**
 * Automated verification suite for Milestone 2 (White-Label & Settings File-Store Parity):
 *   npx tsx scripts/whitelabel-check.ts
 *
 * Covers:
 *  1. Atomic SETTINGS_DIR/{brand,theme,ai}.json load/save/reset without DATABASE_URL
 *  2. Extended Brand validation (valid + invalid favicon, logo, URLs, supportEmail, copyright) & API route
 *  3. Dynamic brand.name in buildOpenApiSpec, /api/v1/openapi.json, /api/v1/docs, and AI prompts
 *  4. BRAND_* env var defaults & sanitization (keeping netcup/anexia/DE fallbacks intact)
 */
import "./server-runtime";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

async function runAiChatAdminSubcheck(): Promise<void> {
  const { POST } = await import("../src/app/api/reports/ai-chat/route");
  const res = await POST(
    new NextRequest("http://localhost:3000/api/reports/ai-chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        messages: [{ role: "user", content: "Zeige Tickets pro Team" }],
        slug: "nonexistent-admin-check-slug",
      }),
    }),
  );
  // Global admin with DEV_USER_TEAMS="" must pass the edit-permission guard (404 missing slug, never 403)
  assert.equal(res.status, 404);
}

async function runEnvDefaultsSubcheck(): Promise<void> {
  const { brandDefaults, loadBrand } = await import("../src/lib/brand");
  const mode = process.argv[2];
  if (mode === "--env-valid") {
    const def = brandDefaults();
    assert.equal(def.name, "Env Brand");
    assert.equal(def.favicon, "/brand/env-favicon.svg");
    assert.equal(def.supportEmail, "help@env.example");
    assert.equal(def.supportUrl, "https://support.env.example/");
    assert.equal(def.imprintUrl, "https://env.example/imprint");
    assert.equal(def.privacyUrl, "https://env.example/privacy");
    assert.equal(def.copyright, "© 2026 Env Brand");
    const loaded = await loadBrand();
    assert.deepEqual(loaded, def);
    return;
  }
  if (mode === "--env-sanitize") {
    const def = brandDefaults();
    assert.equal(def.logo, "/logo.svg");
    assert.equal(def.favicon, undefined);
    assert.equal(def.supportEmail, undefined);
    assert.equal(def.supportUrl, undefined);
    assert.equal(def.imprintUrl, undefined);
    assert.equal(def.privacyUrl, undefined);
    assert.equal(def.repoUrl, undefined);
    assert.equal(def.copyright?.length, 160);
    const loaded = await loadBrand();
    assert.equal(loaded.favicon, undefined);
  }
}

async function main(): Promise<void> {
  if (process.argv[2] === "--env-valid" || process.argv[2] === "--env-sanitize") {
    await runEnvDefaultsSubcheck();
    return;
  }
  if (process.argv[2] === "--ai-chat-admin") {
    await runAiChatAdminSubcheck();
    return;
  }

  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "whitelabel-check-"));
  const settingsDir = path.join(tmpRoot, "settings");

  const envMut = process.env as Record<string, string | undefined>;
  envMut.NODE_ENV = "test";
  envMut.AUTH_MODE = "dev";
  envMut.DEV_USER_ROLE = "admin";
  envMut.SESSION_SECRET = "whitelabel-check-test-secret-at-least-32-chars";
  envMut.DATABASE_URL = "";
  envMut.CLICKHOUSE_URL = "";
  envMut.SETTINGS_DIR = settingsDir;

  try {
    // 1. Atomic file-store round-trip for brand, theme, ai without DATABASE_URL
    const { brandDefaults, loadBrand, saveBrand, resetBrand, validateBrand } = await import("../src/lib/brand");
    const { loadTheme, saveTheme, resetTheme } = await import("../src/lib/theme-config");
    const { themeDefaults } = await import("../src/lib/theme-tokens");
    const { loadAiConfig, saveAiConfig, resetAiConfig } = await import("../src/lib/ai-config");
    const { isEncrypted } = await import("../src/lib/secrets");

    const baseBrand = brandDefaults();
    assert.equal(baseBrand.name, "Analytics Cockpit");
    assert.deepEqual(await loadBrand(), baseBrand);

    await saveBrand({
      name: "Acme Analytics",
      sub: "BI",
      description: "Customer BI Portal",
      logo: "/brand/acme.svg",
      favicon: "/brand/acme-icon.svg",
      repoUrl: "https://git.acme.example/cockpit",
      supportEmail: "support@acme.example",
      supportUrl: "https://support.acme.example",
      imprintUrl: "https://acme.example/imprint",
      privacyUrl: "https://acme.example/privacy",
      copyright: "© 2026 Acme Corp",
    });

    const loadedBrand = await loadBrand();
    assert.equal(loadedBrand.name, "Acme Analytics");
    assert.equal(loadedBrand.favicon, "/brand/acme-icon.svg");
    assert.equal(loadedBrand.supportEmail, "support@acme.example");
    assert.equal(loadedBrand.supportUrl, "https://support.acme.example/");
    assert.equal(loadedBrand.imprintUrl, "https://acme.example/imprint");
    assert.equal(loadedBrand.privacyUrl, "https://acme.example/privacy");
    assert.equal(loadedBrand.copyright, "© 2026 Acme Corp");

    const brandFileRaw = await readFile(path.join(settingsDir, "brand.json"), "utf8");
    assert.equal(JSON.parse(brandFileRaw).name, "Acme Analytics");

    await resetBrand();
    assert.deepEqual(await loadBrand(), baseBrand);

    // Theme file-store round-trip
    const defAnexia = themeDefaults("anexia");
    assert.deepEqual(await loadTheme("anexia"), defAnexia);
    await saveTheme({ dark: { link: "#123456" }, light: { bg: "#abcdef" } });
    const loadedTheme = await loadTheme("anexia");
    assert.equal(loadedTheme.dark.link, "#123456");
    assert.equal(loadedTheme.light.bg, "#abcdef");
    assert.equal(loadedTheme.dark.bg, defAnexia.dark.bg);
    await resetTheme();
    assert.deepEqual(await loadTheme("anexia"), defAnexia);

    // AI config file-store round-trip (secret encrypted at rest)
    assert.deepEqual(await loadAiConfig(), { providers: [], assignments: {} });
    await saveAiConfig({
      providers: [
        {
          id: "p_acme",
          name: "Acme LLM",
          kind: "openai",
          baseUrl: "https://llm.acme.example/v1",
          apiKey: "sk-acme-plain-secret",
        },
      ],
      assignments: {
        chat: { providerId: "p_acme", model: "acme-chat-1" },
      },
    });
    const aiFileRaw = await readFile(path.join(settingsDir, "ai.json"), "utf8");
    const aiDisk = JSON.parse(aiFileRaw) as { providers: { apiKey?: string }[] };
    const storedApiKey = aiDisk.providers[0]?.apiKey;
    assert.ok(typeof storedApiKey === "string" && isEncrypted(storedApiKey), "AI apiKey must be encrypted in ai.json");
    assert.equal(aiFileRaw.includes("sk-acme-plain-secret"), false, "plaintext apiKey must not appear in ai.json");
    const loadedAi = await loadAiConfig();
    assert.equal(loadedAi.providers[0]?.apiKey, "sk-acme-plain-secret");
    assert.equal(loadedAi.assignments.chat?.model, "acme-chat-1");
    await resetAiConfig();
    assert.deepEqual(await loadAiConfig(), { providers: [], assignments: {} });
    check("SETTINGS_DIR/{brand,theme,ai}.json load/save/reset parity without DATABASE_URL", true);

    // 2. Extended Brand validation + admin route
    const valid = validateBrand({
      name: "  Valid\r\nBrand\nName  ",
      sub: "Sub",
      description: "Desc",
      logo: "/brand/logo.svg",
      favicon: "/brand/fav.svg",
      repoUrl: "https://example.com/repo",
      supportEmail: "help@example.com",
      supportUrl: "http://support.example.com/help",
      imprintUrl: "https://example.com/imprint",
      privacyUrl: "https://example.com/privacy",
      copyright: "x".repeat(160),
    });
    assert.equal(valid.name, "Valid Brand Name");
    assert.equal(valid.favicon, "/brand/fav.svg");

    // Disk merge must also normalize newlines in brand.name
    await writeFile(path.join(settingsDir, "brand.json"), JSON.stringify({ name: "Disk\r\nInjected\nBrand" }));
    assert.equal((await loadBrand()).name, "Disk Injected Brand");
    await resetBrand();

    const invalidCases: unknown[] = [
      { name: "   " },
      { name: "\r\n\t" },
      { name: "Ok", favicon: "https://evil.com/fav.ico" },
      { name: "Ok", favicon: "//evil.com/fav.ico" },
      { name: "Ok", favicon: "/../etc/passwd" },
      { name: "Ok", favicon: "/a//b.ico" },
      { name: "Ok", favicon: "favicon.ico" },
      { name: "Ok", logo: "//evil.com/logo.svg" },
      { name: "Ok", logo: "/../logo.svg" },
      { name: "Ok", supportUrl: "javascript:alert(1)" },
      { name: "Ok", imprintUrl: "ftp://example.com/imprint" },
      { name: "Ok", privacyUrl: "not-a-url" },
      { name: "Ok", repoUrl: "file:///etc/passwd" },
      { name: "Ok", supportEmail: "invalid-email" },
      { name: "Ok", supportEmail: "foo@bar" },
      { name: "Ok", copyright: "x".repeat(161) },
    ];
    for (const bad of invalidCases) {
      assert.throws(() => validateBrand(bad), `Expected validation error for ${JSON.stringify(bad)}`);
    }

    const { GET: getBrandRoute, PUT: putBrandRoute } = await import("../src/app/api/admin/settings/brand/route");
    const putBad = await putBrandRoute(
      new NextRequest("http://localhost:3000/api/admin/settings/brand", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Acme", favicon: "//evil.com/fav.ico" }),
      }),
    );
    assert.equal(putBad.status, 400);

    const putOk = await putBrandRoute(
      new NextRequest("http://localhost:3000/api/admin/settings/brand", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Acme <Analytics>",
          sub: "Acme",
          description: "Desc",
          logo: "/logo.svg",
          favicon: "/brand/acme.svg",
          supportEmail: "support@acme.example",
          supportUrl: "https://support.acme.example",
          imprintUrl: "https://acme.example/imprint",
          privacyUrl: "https://acme.example/privacy",
          copyright: "© 2026 Acme",
        }),
      }),
    );
    assert.equal(putOk.status, 200);
    const getOk = await getBrandRoute();
    assert.equal(getOk.status, 200);
    const getJson = (await getOk.json()) as { name: string; favicon?: string };
    assert.equal(getJson.name, "Acme <Analytics>");
    assert.equal(getJson.favicon, "/brand/acme.svg");
    check("Extended Brand validation & /api/admin/settings/brand route", true);

    // 3. Dynamic brand.name in OpenAPI, Swagger docs & prompts without hardcoded netcup leaks
    const { buildOpenApiSpec, openApiSpec } = await import("../src/lib/api/spec");
    const customSpec = buildOpenApiSpec("Acme Analytics");
    assert.equal(customSpec.info.title, "Acme Analytics API");
    assert.equal(JSON.stringify(customSpec).toLowerCase().includes("netcup"), false, "custom OpenAPI spec must not leak netcup");
    assert.equal(openApiSpec.info.title, "netcup Analytics Cockpit API", "default openApiSpec export preserved");

    const { GET: getOpenApi } = await import("../src/app/api/v1/openapi.json/route");
    const { GET: getDocs } = await import("../src/app/api/v1/docs/route");

    const openApiRes = await getOpenApi();
    assert.equal(openApiRes.status, 200);
    const openApiJson = (await openApiRes.json()) as { info: { title: string } };
    assert.equal(openApiJson.info.title, "Acme <Analytics> API");

    const docsRes = await getDocs();
    assert.equal(docsRes.status, 200);
    const docsHtml = await docsRes.text();
    assert.equal(docsHtml.includes("<title>Acme &lt;Analytics&gt; · API-Dokumentation</title>"), true);
    assert.equal(docsHtml.toLowerCase().includes("netcup"), false, "/api/v1/docs must not leak netcup when branded");

    const { buildSystemPrompt } = await import("../src/lib/report/ai/prompt");
    const customPrompt = buildSystemPrompt([], "Acme Analytics");
    assert.equal(customPrompt.includes("Acme Analytics"), true);
    assert.equal(customPrompt.toLowerCase().includes("netcup"), false, "buildSystemPrompt must not leak netcup when branded");
    const defaultPrompt = buildSystemPrompt([]);
    assert.equal(defaultPrompt.includes("netcup Analytics Cockpit"), true, "buildSystemPrompt default fallback preserved");

    for (const rel of ["src/lib/ask.ts", "src/lib/report/generate.ts"]) {
      const src = await readFile(path.join(root, rel), "utf8");
      assert.equal(src.includes("loadBrand"), true, `${rel} must call loadBrand()`);
      assert.equal(src.includes("/[\\r\\n]+/g"), true, `${rel} must collapse newlines in brand.name`);
    }
    check("Dynamic brand.name in OpenAPI spec, Swagger docs, and AI prompts", true);

    runSubcheck("--ai-chat-admin", {
      NODE_ENV: "test",
      AUTH_MODE: "dev",
      DEV_USER_ROLE: "admin",
      DEV_USER_TEAMS: "",
      SESSION_SECRET: "whitelabel-check-test-secret-at-least-32-chars",
      DATABASE_URL: "",
      REPORT_DEFINITIONS_DIR: path.join(tmpRoot, "report-defs"),
    });
    check("Global admin without teams allowed in /api/reports/ai-chat", true);

    // 4. Env var defaults & sanitization
    runSubcheck("--env-valid", {
      NODE_ENV: "test",
      AUTH_MODE: "dev",
      SESSION_SECRET: "whitelabel-check-test-secret-at-least-32-chars",
      DATABASE_URL: "",
      SETTINGS_DIR: path.join(tmpRoot, "env-valid"),
      BRAND_NAME: "Env Brand",
      BRAND_FAVICON: "/brand/env-favicon.svg",
      BRAND_SUPPORT_EMAIL: "help@env.example",
      BRAND_SUPPORT_URL: "https://support.env.example",
      BRAND_IMPRINT_URL: "https://env.example/imprint",
      BRAND_PRIVACY_URL: "https://env.example/privacy",
      BRAND_COPYRIGHT: "© 2026 Env Brand",
    });

    runSubcheck("--env-sanitize", {
      NODE_ENV: "test",
      AUTH_MODE: "dev",
      SESSION_SECRET: "whitelabel-check-test-secret-at-least-32-chars",
      DATABASE_URL: "",
      SETTINGS_DIR: path.join(tmpRoot, "env-sanitize"),
      BRAND_LOGO: "../bad.svg",
      BRAND_FAVICON: "//evil.com/fav.ico",
      BRAND_SUPPORT_EMAIL: "not-an-email",
      BRAND_SUPPORT_URL: "javascript:alert(1)",
      BRAND_IMPRINT_URL: "ftp://example.com",
      BRAND_PRIVACY_URL: "invalid",
      BRAND_REPO_URL: "mailto:x@y.z",
      BRAND_COPYRIGHT: "c".repeat(200),
    });
    check("BRAND_* env defaults and invalid env value sanitization", true);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
