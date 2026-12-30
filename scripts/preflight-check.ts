/**
 * Automated verification suite for production preflight checks (`scripts/preflight.ts`):
 *   npx tsx scripts/preflight-check.ts
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  formatPreflightReport,
  redactSecrets,
  runPreflight,
  type PreflightResult,
} from "./preflight";

function check(name: string, ok: boolean, detail = ""): void {
  console.log(`${ok ? "ok  " : "FAIL"} – ${name}${detail ? ` (${detail})` : ""}`);
  if (!ok) process.exitCode = 1;
}

function makeDirsEnv(root: string): Record<string, string> {
  return {
    REPORTS_DIR: path.join(root, "reports"),
    REPORT_DEFINITIONS_DIR: path.join(root, "report-definitions"),
    DATA_MODEL_DIR: path.join(root, "data-model"),
    DASHBOARDS_DIR: path.join(root, "dashboards"),
    SETTINGS_DIR: path.join(root, "settings"),
  };
}

function validProdEnv(root: string): Record<string, string> {
  return {
    NODE_ENV: "production",
    APP_URL: "https://cockpit.customer.example",
    SESSION_SECRET: "x9K!mP2qL8vR4tW7zN3cB6yH5jD1fG0sA4uE9",
    SECRETS_ENCRYPTION_KEY: "k7M#pQ4wZ9nV2bX8cL5rT1yH6jD3fG0s",
    AUTH_MODE: "oidc",
    OIDC_ISSUER: "https://sso.customer.example/adfs",
    OIDC_CLIENT_ID: "analytics-cockpit-prod",
    OIDC_CLIENT_SECRET: "oidc-client-secret-value-987654",
    DATABASE_URL: "postgres://cockpit:pg-prod-secret-pass-42@db.internal:5432/cockpit",
    CLICKHOUSE_URL: "http://clickhouse.internal:8123",
    CLICKHOUSE_DATABASE: "analytics",
    CLICKHOUSE_USER: "cockpit",
    CLICKHOUSE_PASSWORD: "ch-prod-secret-pass-42",
    LLM_API_KEY: "sk-live-llm-secret-key-9999",
    TIDI_TOKEN: "tidi_pat_secret_token_9999",
    REPORTS_TOKEN: "reports-cron-secret-token-9999",
    ...makeDirsEnv(root),
  };
}

function assertNoSecretsLeaked(result: PreflightResult, secrets: string[]): void {
  const rendered = `${formatPreflightReport(result)}\n${JSON.stringify(result)}`;
  for (const s of secrets) {
    assert.equal(rendered.includes(s), false, `Output leaked secret material`);
  }
}

async function main(): Promise<void> {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "preflight-check-"));
  try {
    // 1. Valid production config passes + writes/cleans temp probes in all 5 data dirs
    {
      const env = validProdEnv(path.join(tmpRoot, "valid"));
      const res = await runPreflight({
        env,
        probeDb: async () => ({ version: "17.2", migrationsCount: null }),
        probeClickHouse: async () => ({ version: "24.8.3.1" }),
      });
      assert.equal(res.ok, true, formatPreflightReport(res));
      assert.equal(res.summary.fail, 0);
      assert.equal(res.summary.warn, 0);
      assert.ok(res.checks.some((c) => c.name === "postgres" && c.status === "pass" && c.detail.includes("migrations pending")));
      assert.ok(res.checks.some((c) => c.name === "clickhouse" && c.status === "pass"));

      for (const dir of Object.values(makeDirsEnv(path.join(tmpRoot, "valid")))) {
        const entries = await readdir(dir);
        assert.equal(entries.length, 0, `Probe temp file leaked in ${dir}`);
      }
      assertNoSecretsLeaked(res, [
        env.SESSION_SECRET,
        env.SECRETS_ENCRYPTION_KEY,
        env.OIDC_CLIENT_SECRET,
        "pg-prod-secret-pass-42",
        env.CLICKHOUSE_PASSWORD,
        env.LLM_API_KEY,
        env.TIDI_TOKEN,
        env.REPORTS_TOKEN,
      ]);
      check("valid production config passes without warnings or leaked probe files", true);
    }

    // 2. AUTH_MODE=dev in production fails
    {
      const env = { ...validProdEnv(path.join(tmpRoot, "dev-prod")), AUTH_MODE: "dev" };
      const res = await runPreflight({ env, skipConnections: true });
      assert.equal(res.ok, false);
      assert.ok(res.checks.some((c) => c.status === "fail" && c.detail.includes("AUTH_MODE=dev")));
      check("AUTH_MODE=dev in production fails", true);
    }

    // 3. Weak / short / default SESSION_SECRET failures
    {
      const shortEnv = { ...validProdEnv(path.join(tmpRoot, "short-secret")), SESSION_SECRET: "too-short-secret" };
      const shortRes = await runPreflight({ env: shortEnv, skipConnections: true });
      assert.equal(shortRes.ok, false);
      assert.ok(shortRes.checks.some((c) => c.status === "fail" && c.detail.includes("SESSION_SECRET")));

      const exampleEnv = {
        ...validProdEnv(path.join(tmpRoot, "example-secret")),
        SESSION_SECRET: "change-me-to-a-long-random-string-of-at-least-32-chars",
      };
      const exampleRes = await runPreflight({ env: exampleEnv, skipConnections: true });
      assert.equal(exampleRes.ok, false);
      assert.ok(exampleRes.checks.some((c) => c.name === "session_secret" && c.status === "fail"));

      const devSecretEnv = {
        ...validProdEnv(path.join(tmpRoot, "dev-secret")),
        SESSION_SECRET: "dev-secret-dev-secret-dev-secret-1234",
      };
      const devSecretRes = await runPreflight({ env: devSecretEnv, skipConnections: true });
      assert.equal(devSecretRes.ok, false);
      assert.ok(devSecretRes.checks.some((c) => c.name === "session_secret" && c.status === "fail"));

      const lowEntropyEnv = {
        ...validProdEnv(path.join(tmpRoot, "low-entropy")),
        SESSION_SECRET: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      };
      const lowEntropyRes = await runPreflight({ env: lowEntropyEnv, skipConnections: true });
      assert.equal(lowEntropyRes.ok, false);
      assert.ok(lowEntropyRes.checks.some((c) => c.name === "session_secret" && c.status === "fail"));

      check("weak, short, placeholder, and low-entropy SESSION_SECRET fail in production", true);
    }

    // 4. Invalid APP_URL failures
    {
      for (const badUrl of [
        "not-a-url",
        "ftp://cockpit.customer.example",
        "http://localhost:3000",
        "http://127.0.0.1:3000",
      ]) {
        const env = { ...validProdEnv(path.join(tmpRoot, "bad-url")), APP_URL: badUrl };
        const res = await runPreflight({ env, skipConnections: true });
        assert.equal(res.ok, false, `Expected failure for APP_URL=${badUrl}`);
        assert.ok(
          res.checks.some((c) => c.name === "app_url" && c.status === "fail"),
          `Expected app_url fail for ${badUrl}`,
        );
      }

      const httpProdEnv = { ...validProdEnv(path.join(tmpRoot, "http-prod")), APP_URL: "http://cockpit.internal" };
      const httpProdRes = await runPreflight({ env: httpProdEnv, skipConnections: true });
      assert.equal(httpProdRes.ok, true);
      assert.ok(httpProdRes.checks.some((c) => c.name === "app_url" && c.status === "warn"));
      check("invalid and loopback APP_URL fail in production; plain http warns", true);
    }

    // 5. SECRETS_ENCRYPTION_KEY warning when unset with DB/prod
    {
      const env = validProdEnv(path.join(tmpRoot, "no-enc-key"));
      delete env.SECRETS_ENCRYPTION_KEY;
      const res = await runPreflight({ env, skipConnections: true });
      assert.equal(res.ok, true);
      assert.ok(res.checks.some((c) => c.name === "secrets_encryption_key" && c.status === "warn"));
      check("missing SECRETS_ENCRYPTION_KEY warns when DATABASE_URL / prod active", true);
    }

    // 6. Directory writability failure when path is not a writable directory
    {
      const badDirRoot = path.join(tmpRoot, "bad-dirs");
      const env = validProdEnv(badDirRoot);
      const blockerFile = path.join(tmpRoot, "not-a-directory");
      await writeFile(blockerFile, "file", "utf8");
      env.REPORTS_DIR = blockerFile;

      const res = await runPreflight({ env, skipConnections: true });
      assert.equal(res.ok, false);
      assert.ok(res.checks.some((c) => c.name === "dir:REPORTS_DIR" && c.status === "fail"));
      check("non-directory / unwritable data directory fails preflight", true);
    }

    // 7. Connectivity flags & zero-secret-leakage even when probes throw credentialed errors
    {
      const env = validProdEnv(path.join(tmpRoot, "leak-test"));
      const dbPass = "pg-prod-secret-pass-42";
      const chPass = "ch-prod-secret-pass-42";
      const bearer = "SecretBearerHeaderTokenXYZ";

      const failRes = await runPreflight({
        env,
        probeDb: async () => {
          throw new Error(
            `connect failed for postgres://cockpit:${dbPass}@db.internal:5432/cockpit password=${dbPass} session=${env.SESSION_SECRET}`,
          );
        },
        probeClickHouse: async () => {
          throw new Error(`HTTP 401 Authorization: Bearer ${bearer} password=${chPass}`);
        },
      });
      assert.equal(failRes.ok, false);
      assert.ok(failRes.checks.some((c) => c.name === "postgres" && c.status === "fail"));
      assert.ok(failRes.checks.some((c) => c.name === "clickhouse" && c.status === "fail"));
      assertNoSecretsLeaked(failRes, [
        dbPass,
        chPass,
        bearer,
        env.SESSION_SECRET,
        env.SECRETS_ENCRYPTION_KEY,
        env.OIDC_CLIENT_SECRET,
        env.LLM_API_KEY,
        env.TIDI_TOKEN,
        env.REPORTS_TOKEN,
      ]);

      const noDbEnv = { ...validProdEnv(path.join(tmpRoot, "no-db")) };
      delete noDbEnv.DATABASE_URL;
      delete noDbEnv.CLICKHOUSE_URL;
      const missingConn = await runPreflight({
        env: noDbEnv,
        checkDb: true,
        checkClickHouse: true,
      });
      assert.equal(missingConn.ok, false);
      assert.ok(missingConn.checks.some((c) => c.name === "postgres" && c.status === "fail"));
      assert.ok(missingConn.checks.some((c) => c.name === "clickhouse" && c.status === "fail"));

      const directRedacted = redactSecrets(
        "postgres://user:TopSecretPass99@host:5432/db Bearer TopSecretJwt123 token=MySecretTok",
        ["CustomLiteralSecret!"],
      );
      assert.equal(directRedacted.includes("TopSecretPass99"), false);
      assert.equal(directRedacted.includes("TopSecretJwt123"), false);
      assert.equal(directRedacted.includes("MySecretTok"), false);
      assert.equal(directRedacted.includes("CustomLiteralSecret!"), false);
      check("zero secret leakage across error messages, probes, and reports", true);
    }

    // 8. Real CLI execution via `tsx` + `getConfig()` in isolated child processes
    {
      const tsxCli = path.resolve(process.cwd(), "node_modules", "tsx", "dist", "cli.mjs");
      const preflightCli = path.resolve(process.cwd(), "scripts", "preflight.ts");
      const cliEnv = validProdEnv(path.join(tmpRoot, "cli-valid"));
      const childBaseEnv: NodeJS.ProcessEnv = {
        ...cliEnv,
        NODE_ENV: "production",
        PATH: process.env.PATH ?? "",
        SystemRoot: process.env.SystemRoot ?? "",
      };
      const stdout = execFileSync(process.execPath, [tsxCli, preflightCli, "--skip-connections", "--json"], {
        cwd: tmpRoot,
        env: childBaseEnv,
        encoding: "utf8",
      });
      const parsed = JSON.parse(stdout) as PreflightResult;
      assert.equal(parsed.ok, true);
      assert.equal(parsed.nodeEnv, "production");
      assertNoSecretsLeaked(parsed, [
        cliEnv.SESSION_SECRET,
        cliEnv.SECRETS_ENCRYPTION_KEY,
        cliEnv.OIDC_CLIENT_SECRET,
        "pg-prod-secret-pass-42",
        cliEnv.CLICKHOUSE_PASSWORD,
      ]);

      let failedAsExpected = false;
      try {
        execFileSync(process.execPath, [tsxCli, preflightCli, "--skip-connections"], {
          cwd: tmpRoot,
          env: {
            ...childBaseEnv,
            AUTH_MODE: "dev",
          },
          stdio: "pipe",
          encoding: "utf8",
        });
      } catch (err) {
        const status = (err as { status?: number }).status;
        failedAsExpected = status === 1;
      }
      assert.equal(failedAsExpected, true, "CLI must exit 1 when preflight fails");
      check("CLI execution via getConfig() passes on valid prod env and exits 1 on invalid env", true);
    }
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
