/**
 * Automated verification suite for Scheduled Report Digests & Threshold Alerts:
 *   npm run alerts:check
 *
 * Covers:
 *  1. Pure metric extraction (`total`/`latest`/`max`/`min`), threshold evaluation, cooldown window,
 *     CR/LF header-injection sanitization, and Slack / MS Teams / Generic / Email payload formatting
 *  2. Zod validation (`alertRuleInputSchema`) and secret masking (`maskWebhookUrl`, `maskAlertRule`,
 *     `mergeMaskedAlertChannel`)
 *  3. SSRF block (`deliverWebhook` to cloud metadata IP `169.254.169.254` throws `SsrfBlockedError`)
 *  4. BetrVG & governance isolation (`validateAlertReportTarget` accepts published non-personal reports
 *     and strictly rejects `perPerson` cubes, drafts, private reports, and role-restricted folders)
 *  5. End-to-end execution with AES-256-GCM encryption at rest (`alerts-rules.json`), local mock
 *     webhook server (`Slack` + `Generic` JSON + `Authorization` header), threshold cooldown suppression,
 *     test-mode cooldown bypass, `ok_no_trigger`, delivery history, and `runDueAlerts`
 *  6. Zero-dependency native SMTP delivery (`deliverEmail`) against a local mock SMTP server
 *  7. Settings registry (`alerts` section & legacy `notifications`/`automations` aliases)
 */
import "./server-runtime";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CubeResult } from "../src/lib/cube/engine";
import {
  evaluateThreshold,
  extractMetricValue,
  formatAlertPayload,
  isInCooldown,
  sanitizeSingleLine,
} from "../src/lib/alerts/evaluate";
import {
  ALERT_SECRET_MASK,
  alertRuleInputSchema,
  maskAlertRule,
  maskWebhookUrl,
  type AlertRuleRecord,
} from "../src/lib/alerts/types";
import { LEGACY_SECTION_ALIASES, resolveSection, SETTINGS_SECTIONS } from "../src/components/settings/registry";

type RecordedWebhook = {
  method: string;
  url: string;
  auth?: string;
  body: Record<string, unknown>;
};

async function startMockWebhookServer(): Promise<{
  url: string;
  requests: RecordedWebhook[];
  close: () => Promise<void>;
}> {
  const requests: RecordedWebhook[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        // leave empty
      }
      requests.push({
        method: req.method ?? "",
        url: req.url ?? "",
        auth: req.headers.authorization,
        body,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind mock webhook server");

  return {
    url: `http://127.0.0.1:${addr.port}/hooks/secret-token-123`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function startMockSmtpServer(): Promise<{
  port: number;
  transcript: string[];
  rawData: string[];
  close: () => Promise<void>;
}> {
  const transcript: string[] = [];
  const rawData: string[] = [];
  const server = net.createServer((socket) => {
    let inData = false;
    let dataBuf = "";
    let lineBuf = "";
    socket.write("220 mock-smtp.local ESMTP Ready\r\n");

    socket.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      if (inData) {
        dataBuf += text;
        if (dataBuf.includes("\r\n.\r\n")) {
          const endIdx = dataBuf.indexOf("\r\n.\r\n");
          rawData.push(dataBuf.slice(0, endIdx));
          inData = false;
          dataBuf = "";
          socket.write("250 2.0.0 Ok: queued\r\n");
        }
        return;
      }

      lineBuf += text;
      const lines = lineBuf.split("\r\n");
      lineBuf = lines.pop() ?? "";
      for (const line of lines) {
        transcript.push(line);
        const upper = line.toUpperCase();
        if (upper.startsWith("EHLO")) {
          socket.write("250-mock-smtp.local\r\n250 8BITMIME\r\n");
        } else if (upper.startsWith("MAIL FROM:") || upper.startsWith("RCPT TO:")) {
          socket.write("250 Ok\r\n");
        } else if (upper === "DATA") {
          inData = true;
          socket.write("354 End data with <CR><LF>.<CR><LF>\r\n");
        } else if (upper === "QUIT") {
          socket.write("221 Bye\r\n");
          socket.end();
        } else {
          socket.write("250 Ok\r\n");
        }
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind mock SMTP server");

  return {
    port: addr.port,
    transcript,
    rawData,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function main() {
  let passed = 0;
  const check = (label: string, fn: () => void) => {
    fn();
    passed++;
    console.log(`  ✓ ${label}`);
  };

  console.log("1. Pure evaluation, threshold logic, cooldown & payload formatting");
  const sampleResult: CubeResult = {
    cubeId: "eingang",
    cubeLabel: "Ticket-Eingang",
    rowFields: [{ key: "Monat", dimension: "Monat", label: "Monat" }],
    columns: ["Eingang", "Geschlossen"],
    columnMeta: [
      { label: "Eingang", measure: "eingang", measureLabel: "Ticket-Eingang", decimals: 0 },
      { label: "Geschlossen", measure: "geschlossen", measureLabel: "Geschlossen", decimals: 0 },
    ],
    rows: [
      { key: "2026-01", keys: ["2026-01"], label: "2026-01", labels: ["2026-01"], values: [120, 110] },
      { key: "2026-02", keys: ["2026-02"], label: "2026-02", labels: ["2026-02"], values: [250, 200] },
      { key: "2026-03", keys: ["2026-03"], label: "2026-03", labels: ["2026-03"], values: [80, 95] },
    ],
    totals: [450, 405],
    show: { totalRow: true, totalColumn: false },
    hiddenRows: 0,
  };

  check("extractMetricValue handles total, latest, max, min & measure selection", () => {
    assert.equal(extractMetricValue(sampleResult, { aggregate: "total" }).value, 450);
    assert.equal(extractMetricValue(sampleResult, { measure: "geschlossen", aggregate: "total" }).value, 405);
    const latest = extractMetricValue(sampleResult, { aggregate: "latest" });
    assert.equal(latest.value, 80);
    assert.equal(latest.rowLabel, "2026-03");
    const max = extractMetricValue(sampleResult, { aggregate: "max" });
    assert.equal(max.value, 250);
    assert.equal(max.rowLabel, "2026-02");
    const min = extractMetricValue(sampleResult, { aggregate: "min" });
    assert.equal(min.value, 80);
    assert.equal(min.rowLabel, "2026-03");
    const empty: CubeResult = { ...sampleResult, rows: [], totals: [null, null] };
    assert.equal(extractMetricValue(empty, { aggregate: "total" }).value, null);
  });

  check("evaluateThreshold handles all operators and null safety", () => {
    assert.equal(evaluateThreshold(101, ">", 100), true);
    assert.equal(evaluateThreshold(100, ">", 100), false);
    assert.equal(evaluateThreshold(100, ">=", 100), true);
    assert.equal(evaluateThreshold(99, "<", 100), true);
    assert.equal(evaluateThreshold(100, "<=", 100), true);
    assert.equal(evaluateThreshold(100, "=", 100), true);
    assert.equal(evaluateThreshold(null, ">", 0), false);
  });

  check("isInCooldown respects cooldown window and zero cooldown", () => {
    const now = new Date("2026-06-01T10:30:00.000Z");
    assert.equal(isInCooldown("2026-06-01T10:00:00.000Z", 60, now), true);
    assert.equal(isInCooldown("2026-06-01T09:00:00.000Z", 60, now), false);
    assert.equal(isInCooldown("2026-06-01T10:29:00.000Z", 0, now), false);
    assert.equal(isInCooldown(null, 60, now), false);
  });

  check("sanitizeSingleLine strips CR/LF and formatAlertPayload formats Slack/Teams/Generic/Email", () => {
    assert.equal(sanitizeSingleLine("Line1\r\nBcc: evil@attacker.test\nLine2"), "Line1 Bcc: evil@attacker.test Line2");
    const extracted = extractMetricValue(sampleResult, { aggregate: "total" });
    const baseRule: Pick<AlertRuleRecord, "id" | "name" | "kind" | "reportSlug" | "condition" | "channel"> = {
      id: 1,
      name: "SLA Breach\r\nInject",
      kind: "threshold",
      reportSlug: "ticket-digest",
      condition: { aggregate: "total", op: ">", value: 400, cooldownMinutes: 60 },
      channel: { type: "webhook", format: "slack", url: "https://hooks.slack.com/services/a/b/c" },
    };
    const slack = formatAlertPayload({
      brandName: "Acme Cockpit",
      appUrl: "https://cockpit.example.com",
      rule: baseRule,
      reportTitle: "Support Eingang",
      result: sampleResult,
      extracted,
      triggered: true,
      timestampIso: "2026-06-01T10:00:00.000Z",
    });
    assert.ok(Array.isArray(slack.webhookJson.blocks));
    assert.ok(!/[\r\n]/.test(slack.subject));

    const teams = formatAlertPayload({
      brandName: "Acme Cockpit",
      appUrl: "https://cockpit.example.com",
      rule: { ...baseRule, channel: { type: "webhook", format: "teams", url: "https://outlook.office.com/webhook/x" } },
      reportTitle: "Support Eingang",
      result: sampleResult,
      extracted,
      triggered: true,
      timestampIso: "2026-06-01T10:00:00.000Z",
    });
    assert.equal(teams.webhookJson["@type"], "MessageCard");

    const generic = formatAlertPayload({
      brandName: "Acme Cockpit",
      appUrl: "https://cockpit.example.com",
      rule: { ...baseRule, channel: { type: "webhook", format: "generic", url: "https://example.com/hook" } },
      reportTitle: "Support Eingang",
      result: sampleResult,
      extracted,
      triggered: true,
      timestampIso: "2026-06-01T10:00:00.000Z",
    });
    assert.equal(generic.webhookJson.event, "cockpit.alert.threshold");
    assert.equal((generic.webhookJson.metric as { value: number }).value, 450);
  });

  console.log("2. Schema validation, secret masking & settings registry");
  check("alertRuleInputSchema validates rules and rejects invalid threshold/cron/CRLF inputs", () => {
    assert.equal(
      alertRuleInputSchema.safeParse({
        name: "Bad threshold",
        kind: "threshold",
        reportSlug: "ok-report",
        schedule: { mode: "daily", time: "08:00" },
        condition: null,
        channel: { type: "webhook", format: "slack", url: "https://hooks.slack.com/services/x" },
      }).success,
      false,
    );
    assert.equal(
      alertRuleInputSchema.safeParse({
        name: "Bad cron",
        kind: "digest",
        reportSlug: "ok-report",
        schedule: { mode: "cron", cron: "not a cron" },
        channel: { type: "webhook", format: "slack", url: "https://hooks.slack.com/services/x" },
      }).success,
      false,
    );
    assert.equal(
      alertRuleInputSchema.safeParse({
        name: "CRLF prefix",
        kind: "digest",
        reportSlug: "ok-report",
        schedule: { mode: "daily", time: "08:00" },
        channel: { type: "email", to: ["ops@example.com"], subjectPrefix: "Bad\r\nHeader" },
      }).success,
      false,
    );
    assert.equal(
      alertRuleInputSchema.safeParse({
        name: "Valid Cron Digest",
        kind: "digest",
        reportSlug: "ok-report",
        schedule: { mode: "cron", cron: "0 8 * * 1" },
        channel: { type: "email", to: ["ops@example.com"], subjectPrefix: "[Weekly]" },
      }).success,
      true,
    );
  });

  check("maskWebhookUrl and maskAlertRule hide webhook secret paths and auth headers", () => {
    assert.equal(maskWebhookUrl("https://hooks.slack.com/services/T000/B000/SECRET"), `https://hooks.slack.com/${ALERT_SECRET_MASK}`);
    const rule: AlertRuleRecord = {
      id: 7,
      name: "Test",
      kind: "digest",
      enabled: true,
      reportSlug: "pub",
      schedule: { mode: "daily", time: "08:00" },
      condition: null,
      channel: {
        type: "webhook",
        format: "slack",
        url: "https://hooks.slack.com/services/T000/B000/SECRET",
        authHeader: "Bearer super-secret",
      },
      ownerSub: "admin",
      ownerName: "Admin",
      lastEvaluatedAt: null,
      lastTriggeredAt: null,
      lastStatus: null,
      lastError: null,
      createdAt: "2026-06-01T00:00:00.000Z",
      updatedAt: "2026-06-01T00:00:00.000Z",
    };
    const masked = maskAlertRule(rule);
    assert.equal(masked.channel.type, "webhook");
    if (masked.channel.type === "webhook") {
      assert.ok(!masked.channel.url.includes("SECRET"));
      assert.equal(masked.channel.authHeader, ALERT_SECRET_MASK);
    }
  });

  check("Settings registry exposes admin-only alerts section & legacy aliases", () => {
    const def = SETTINGS_SECTIONS.find((s) => s.id === "alerts");
    assert.ok(def && def.adminOnly && def.group === "adminDataAi");
    assert.equal(LEGACY_SECTION_ALIASES.notifications, "alerts");
    assert.equal(LEGACY_SECTION_ALIASES.automations, "alerts");
    assert.equal(resolveSection("#alerts", true), "alerts");
    assert.equal(resolveSection("#alerts", false), "profile");
  });

  // Start local mock servers & isolated workspace BEFORE importing config-bound server modules
  const tmp = await mkdtemp(path.join(os.tmpdir(), "cockpit-alerts-check-"));
  const webhookSrv = await startMockWebhookServer();
  const smtpSrv = await startMockSmtpServer();

  try {
    const dataModelDir = path.join(tmp, "data-model");
    const reportDefsDir = path.join(tmp, "report-definitions");
    const settingsDir = path.join(tmp, "settings");
    await mkdir(dataModelDir, { recursive: true });
    await mkdir(reportDefsDir, { recursive: true });
    await mkdir(settingsDir, { recursive: true });

    (process.env as Record<string, string>).NODE_ENV = "test";
    process.env.AUTH_MODE = "dev";
    process.env.SESSION_SECRET = "alerts-check-disposable-secret-key-0123456789";
    process.env.DATABASE_URL = "";
    process.env.CLICKHOUSE_URL = "";
    process.env.DATA_MODEL_DIR = dataModelDir;
    process.env.REPORT_DEFINITIONS_DIR = reportDefsDir;
    process.env.SETTINGS_DIR = settingsDir;
    process.env.OUTBOUND_ALLOW_HOSTS = "127.0.0.1";
    process.env.SMTP_HOST = "127.0.0.1";
    process.env.SMTP_PORT = String(smtpSrv.port);
    process.env.SMTP_FROM = "Cockpit Alerts <alerts@example.test>";
    process.env.SMTP_SECURE = "false";

    const nowIso = "2026-06-01T08:00:00.000Z";
    // Write test folders + reports
    await writeFile(
      path.join(tmp, "report-folders.json"),
      JSON.stringify([
        { id: "folder01", name: "Teamlead Only", cube: "eingang", roles: ["teamlead"], createdAt: nowIso },
      ]),
    );
    const writeReport = async (slug: string, overrides: Record<string, unknown>) => {
      await writeFile(
        path.join(reportDefsDir, `${slug}.json`),
        JSON.stringify({
          slug,
          title: `Report ${slug}`,
          mdx: `<QueryCube cube="eingang" spec='{"measures":["eingang"],"rows":["Team"]}' chart="table" />`,
          team: "basic",
          status: "published",
          createdAt: nowIso,
          updatedAt: nowIso,
          publishedAt: nowIso,
          ownerSub: "admin",
          ownerName: "Admin",
          updatedBySub: "admin",
          ...overrides,
        }),
      );
    };

    await writeReport("pub-eingang", {});
    await writeReport("pub-perperson", {
      mdx: `<QueryCube cube="mitarbeiter" spec='{"measures":["geschlossen"],"rows":["Mitglied"]}' chart="table" />`,
    });
    await writeReport("draft-eingang", { status: "draft", publishedAt: undefined });
    await writeReport("private-eingang", { private: true });
    await writeReport("restricted-eingang", { folder: "folder01" });

    const { deliverEmail, deliverWebhook, isSmtpConfigured } = await import("../src/lib/alerts/deliver");
    const {
      createAlertRule,
      getAlertRule,
      listAlertDeliveries,
      mergeMaskedAlertChannel,
    } = await import("../src/lib/alerts/store");
    const {
      executeAlertRule,
      listEligibleAlertReports,
      runDueAlerts,
      validateAlertReportTarget,
    } = await import("../src/lib/alerts/runner");
    const { SsrfBlockedError } = await import("../src/lib/net/safe-fetch");

    console.log("3. SSRF block & BetrVG / visibility guards");
    await assert.rejects(
      () =>
        deliverWebhook(
          { type: "webhook", format: "generic", url: "http://169.254.169.254/latest/meta-data/" },
          { summary: "x", subject: "x", textBody: "x", webhookJson: { test: true } },
        ),
      (err: unknown) => err instanceof SsrfBlockedError,
    );
    passed++;
    console.log("  ✓ SSRF block: cloud metadata IP 169.254.169.254 rejected with SsrfBlockedError");

    const okTarget = await validateAlertReportTarget("pub-eingang");
    assert.equal(okTarget.ok, true);
    const perPersonTarget = await validateAlertReportTarget("pub-perperson");
    assert.equal(perPersonTarget.ok, false);
    assert.match(perPersonTarget.error, /BetrVG|Personenbezogen/i);
    assert.equal((await validateAlertReportTarget("draft-eingang")).ok, false);
    assert.equal((await validateAlertReportTarget("private-eingang")).ok, false);
    assert.equal((await validateAlertReportTarget("restricted-eingang")).ok, false);

    const eligibleList = await listEligibleAlertReports();
    assert.ok(eligibleList.some((r) => r.slug === "pub-eingang"));
    assert.ok(!eligibleList.some((r) => r.slug === "pub-perperson"));
    assert.ok(!eligibleList.some((r) => r.slug === "draft-eingang"));
    assert.ok(!eligibleList.some((r) => r.slug === "private-eingang"));
    assert.ok(!eligibleList.some((r) => r.slug === "restricted-eingang"));
    passed++;
    console.log("  ✓ BetrVG & visibility guards block perPerson, draft, private, and role-restricted reports");

    console.log("4. End-to-end encrypted storage, webhook delivery, cooldown & runDueAlerts");
    const digestRule = await createAlertRule(
      {
        name: "Daily Support Digest",
        kind: "digest",
        enabled: true,
        reportSlug: "pub-eingang",
        schedule: { mode: "daily", time: "08:00" },
        condition: null,
        channel: {
          type: "webhook",
          format: "slack",
          url: webhookSrv.url,
          authHeader: "Bearer secret-test-token",
        },
      },
      { sub: "admin", name: "Admin" },
    );

    const diskText = await readFile(path.join(dataModelDir, "alerts-rules.json"), "utf8");
    assert.ok(diskText.includes("enc:v1:"), "Webhook URL must be encrypted on disk");
    assert.ok(!diskText.includes("secret-token-123"), "Plaintext webhook URL must not appear on disk");
    assert.ok(!diskText.includes("secret-test-token"), "Plaintext auth header must not appear on disk");

    const merged = mergeMaskedAlertChannel(
      {
        type: "webhook",
        format: "slack",
        url: maskWebhookUrl(webhookSrv.url),
        authHeader: ALERT_SECRET_MASK,
      },
      digestRule.channel,
    );
    assert.equal(merged.type, "webhook");
    if (merged.type === "webhook") {
      assert.equal(merged.url, webhookSrv.url);
      assert.equal(merged.authHeader, "Bearer secret-test-token");
    }
    passed++;
    console.log("  ✓ Webhook URL & auth header encrypted at rest (enc:v1:...) and preserved across masked edits");

    const digestOutcome = await executeAlertRule(digestRule, "schedule", new Date("2026-06-01T08:05:00.000Z"));
    assert.equal(digestOutcome.delivery.status, "sent", digestOutcome.delivery.errorMessage ?? "");
    assert.equal(webhookSrv.requests.length, 1);
    assert.equal(webhookSrv.requests[0]!.auth, "Bearer secret-test-token");
    assert.ok(Array.isArray(webhookSrv.requests[0]!.body.blocks));
    passed++;
    console.log("  ✓ Digest rule evaluated cube report & delivered Slack Block Kit webhook with auth header");

    const thresholdRule = await createAlertRule(
      {
        name: "High Volume Alert",
        kind: "threshold",
        enabled: true,
        reportSlug: "pub-eingang",
        schedule: { mode: "hourly", time: "00:00" },
        condition: { aggregate: "total", op: ">", value: 1, cooldownMinutes: 60 },
        channel: { type: "webhook", format: "generic", url: webhookSrv.url },
      },
      { sub: "admin", name: "Admin" },
    );

    const t0 = new Date("2026-06-01T10:05:00.000Z");
    const firstFire = await executeAlertRule(thresholdRule, "schedule", t0);
    assert.equal(firstFire.delivery.status, "sent");
    assert.equal(webhookSrv.requests.length, 2);
    assert.equal(webhookSrv.requests[1]!.body.event, "cockpit.alert.threshold");

    const reloadedThreshold = (await getAlertRule(thresholdRule.id))!;
    assert.equal(reloadedThreshold.lastTriggeredAt, t0.toISOString());

    // 10 min later -> within 60 min cooldown -> suppressed
    const cooled = await executeAlertRule(reloadedThreshold, "schedule", new Date("2026-06-01T10:15:00.000Z"));
    assert.equal(cooled.delivery.status, "cooldown_skipped");
    assert.equal(webhookSrv.requests.length, 2, "Cooldown must suppress duplicate scheduled webhook");

    // Test mode bypasses cooldown
    const testSend = await executeAlertRule(reloadedThreshold, "test", new Date("2026-06-01T10:16:00.000Z"));
    assert.equal(testSend.delivery.status, "sent");
    assert.equal(webhookSrv.requests.length, 3);
    passed++;
    console.log("  ✓ Threshold alert fires, enforces cooldown on repeat scheduled runs, and bypasses cooldown in test mode");

    const quietRule = await createAlertRule(
      {
        name: "Impossible Threshold",
        kind: "threshold",
        enabled: true,
        reportSlug: "pub-eingang",
        schedule: { mode: "hourly", time: "00:00" },
        condition: { aggregate: "total", op: ">", value: 999_999_999, cooldownMinutes: 0 },
        channel: { type: "webhook", format: "generic", url: webhookSrv.url },
      },
      { sub: "admin", name: "Admin" },
    );
    const noTrigger = await executeAlertRule(quietRule, "schedule", new Date("2026-06-01T11:05:00.000Z"));
    assert.equal(noTrigger.delivery.status, "ok_no_trigger");
    assert.equal(webhookSrv.requests.length, 3);

    // runDueAlerts at 12:05 UTC: hourly rules due, daily 08:00 rule already evaluated today at 08:05 -> not due
    const workerSummary = await runDueAlerts("test-worker", new Date("2026-06-01T12:05:00.000Z"));
    assert.equal(workerSummary.checked, 3);
    assert.equal(workerSummary.executed, 2);
    assert.equal(workerSummary.sent, 1);

    const deliveries = await listAlertDeliveries(20);
    assert.ok(deliveries.length >= 6);
    passed++;
    console.log("  ✓ ok_no_trigger, runDueAlerts schedule slots, and delivery history log verified");

    console.log("5. Zero-dependency native SMTP delivery");
    assert.equal(isSmtpConfigured(), true);
    await deliverEmail(
      { type: "email", to: ["ops@example.test", "lead@example.test"], subjectPrefix: "[SLA]" },
      {
        summary: "Test Email Alert",
        subject: "[SLA] Ümlaut Test\r\nInjected",
        textBody: "First line\n.Dot-stuffed line\nLast line",
        webhookJson: {},
      },
    );
    assert.ok(smtpSrv.transcript.some((l) => l.startsWith("EHLO")));
    assert.ok(smtpSrv.transcript.includes("MAIL FROM:<alerts@example.test>"));
    assert.ok(smtpSrv.transcript.includes("RCPT TO:<ops@example.test>"));
    assert.ok(smtpSrv.transcript.includes("RCPT TO:<lead@example.test>"));
    assert.equal(smtpSrv.rawData.length, 1);
    const emailData = smtpSrv.rawData[0]!;
    assert.ok(emailData.includes("Subject: =?UTF-8?B?"));
    assert.ok(emailData.includes("\r\n..Dot-stuffed line\r\n"), "Leading dot must be RFC 5321 dot-stuffed");
    assert.ok(!emailData.includes("\r\nInjected"), "CR/LF header injection must be stripped");

    // Also test RFC 2046 multipart/alternative (plain text + branded HTML) delivery
    await deliverEmail(
      { type: "email", to: ["ops@example.test"], subjectPrefix: "[Digest]" },
      {
        summary: "Multipart Digest",
        subject: "[Digest] Daily Support Brief",
        textBody: "Plain text digest body",
        htmlBody: "<html><body><h1>Branded Digest</h1></body></html>",
        webhookJson: {},
      },
    );
    assert.equal(smtpSrv.rawData.length, 2);
    const multipartData = smtpSrv.rawData[1]!;
    assert.ok(multipartData.includes("Content-Type: multipart/alternative; boundary="));
    assert.ok(multipartData.includes("Content-Type: text/plain; charset=UTF-8"));
    assert.ok(multipartData.includes("Content-Type: text/html; charset=UTF-8"));
    assert.ok(multipartData.includes(Buffer.from("<html><body><h1>Branded Digest</h1></body></html>").toString("base64")));
    passed++;
    console.log("  ✓ Native SMTP client delivered UTF-8 Base64 subject, dot-stuffed text & multipart/alternative HTML");

    console.log(`\nALL ${passed} ALERTS & DIGESTS CHECKS PASSED!`);
  } finally {
    await webhookSrv.close();
    await smtpSrv.close();
    await rm(tmp, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
