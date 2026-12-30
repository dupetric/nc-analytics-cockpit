import "server-only";
import { loadBrand } from "@/lib/brand";
import { getConfig } from "@/lib/config";
import { loadDesign } from "@/lib/design";
import { loadTheme } from "@/lib/theme-config";
import { getCube } from "@/lib/cube/cubes";
import { ensureCubes } from "@/lib/cube/definition-store";
import { runCubeForViewer } from "@/lib/cube/resolve";
import { anyAnalysisFromMdx } from "@/lib/report/editor/builder/spec";
import { listReportDefinitions, loadReportDefinition } from "@/lib/report/editor/store";
import { folderOpenFor, listFolders } from "@/lib/report/folders";
import { listReports, loadReport } from "@/lib/report/mdx/load";
import type { User } from "@/lib/session";
import { executeSqlForViewer } from "@/lib/sql/execute";
import { sqlReportFromMdx } from "@/lib/sql/guard";
import { isScheduleDue } from "@/lib/sync/cron";
import { deliverAlert } from "./deliver";
import {
  evaluateThreshold,
  extractMetricValue,
  formatAlertPayload,
  isInCooldown,
} from "./evaluate";
import { listAlertRules, recordAlertExecution } from "./store";
import type { AlertDeliveryRecord, AlertRuleRecord, AlertTriggerKind } from "./types";

/**
 * Non-personal system viewer used to evaluate automated report alerts/digests.
 * Guarantees BetrVG compliance:
 *  - `cubeScope(SYSTEM_NON_PERSONAL_VIEWER, cubeId)` strictly blocks `perPerson` cubes.
 *  - `resolveSqlScope(SYSTEM_NON_PERSONAL_VIEWER)` maps to `analytics_sql` (non-personal views only).
 *  - `folderOpenFor(SYSTEM_NON_PERSONAL_VIEWER, folder)` blocks role-restricted folders.
 */
const SYSTEM_NON_PERSONAL_VIEWER: User = {
  sub: "system:alerts",
  name: "Automated Alerts",
  role: "employee",
  teams: [],
  memberships: [],
};

export interface AlertEligibilityResult {
  ok: true;
  title: string;
  content: string;
  cubeId: string | null;
  cubeLabel: string | null;
  measures: { key: string; label: string }[];
}

export interface AlertIneligibleResult {
  ok: false;
  error: string;
}

export interface EligibleAlertReportOption {
  slug: string;
  title: string;
  team: string;
  cubeId: string | null;
  cubeLabel: string | null;
  measures: { key: string; label: string }[];
}

async function resolvePublishedPublicReport(
  reportSlug: string,
): Promise<{ ok: true; title: string; content: string } | AlertIneligibleResult> {
  const def = await loadReportDefinition(reportSlug);
  if (def) {
    if (def.status !== "published") {
      return {
        ok: false,
        error: "Nur veröffentlichte Reports sind für automatische Benachrichtigungen zulässig.",
      };
    }
    if (def.private) {
      return {
        ok: false,
        error: "Private Reports dürfen nicht über automatische Benachrichtigungen versendet werden.",
      };
    }
    if (def.folder) {
      const folders = await listFolders();
      const folder = folders.find((f) => f.id === def.folder);
      if (folder && !folderOpenFor(SYSTEM_NON_PERSONAL_VIEWER, folder)) {
        return {
          ok: false,
          error: "Zugriffsbeschränkte Ordner dürfen nicht über automatische Benachrichtigungen versendet werden.",
        };
      }
    }
    return { ok: true, title: def.title, content: def.mdx };
  }

  const vcs = await loadReport(reportSlug);
  if (vcs) {
    return { ok: true, title: vcs.meta.title, content: vcs.content };
  }

  return { ok: false, error: "Report nicht gefunden." };
}

function validateReportContent(title: string, content: string): AlertEligibilityResult | AlertIneligibleResult {
  const analysis = anyAnalysisFromMdx(content);
  if (analysis) {
    const cube = getCube(analysis.cube);
    if (!cube) {
      return { ok: false, error: `Unbekannter Cube „${analysis.cube}“ im Report.` };
    }
    if (cube.perPerson) {
      return {
        ok: false,
        error: "Personenbezogene Cubes (BetrVG) dürfen nicht über automatische Benachrichtigungen oder Webhooks versendet werden.",
      };
    }
    const measures = cube.measures
      .filter((m) => !m.hidden)
      .map((m) => ({ key: m.key, label: m.label }));
    return { ok: true, title, content, cubeId: cube.id, cubeLabel: cube.label, measures };
  }

  const sqlReport = sqlReportFromMdx(content);
  if (sqlReport) {
    return { ok: true, title, content, cubeId: null, cubeLabel: "ClickHouse SQL", measures: [] };
  }

  return {
    ok: false,
    error: "Der Report enthält keine auswertbare Cube- oder SQL-Abfrage.",
  };
}

/**
 * Validates that `reportSlug` is a published, non-private, non-restricted, non-personal report
 * eligible for automated scheduled digests / threshold alerts (enforcing BetrVG isolation).
 */
export async function validateAlertReportTarget(
  reportSlug: string,
): Promise<AlertEligibilityResult | AlertIneligibleResult> {
  await ensureCubes();
  const loaded = await resolvePublishedPublicReport(reportSlug);
  if (!loaded.ok) return loaded;
  return validateReportContent(loaded.title, loaded.content);
}

/**
 * Lists all published, non-private, non-restricted, non-personal reports eligible as alert targets.
 * Used by the Admin Alerts UI to populate the report & measure pickers.
 */
export async function listEligibleAlertReports(): Promise<EligibleAlertReportOption[]> {
  const [vcsMetas, defs, folders] = await Promise.all([
    listReports(),
    listReportDefinitions(),
    listFolders(),
    ensureCubes(),
  ]);

  const out: EligibleAlertReportOption[] = [];
  const seen = new Set<string>();

  for (const def of defs) {
    if (def.status !== "published" || def.private) continue;
    if (def.folder) {
      const folder = folders.find((f) => f.id === def.folder);
      if (folder && !folderOpenFor(SYSTEM_NON_PERSONAL_VIEWER, folder)) continue;
    }
    const check = validateReportContent(def.title, def.mdx);
    if (!check.ok) continue;
    seen.add(def.slug);
    out.push({
      slug: def.slug,
      title: def.title,
      team: def.team,
      cubeId: check.cubeId,
      cubeLabel: check.cubeLabel,
      measures: check.measures,
    });
  }

  for (const meta of vcsMetas) {
    if (seen.has(meta.slug)) continue;
    const vcs = await loadReport(meta.slug);
    if (!vcs) continue;
    const check = validateReportContent(vcs.meta.title, vcs.content);
    if (!check.ok) continue;
    out.push({
      slug: meta.slug,
      title: meta.title,
      team: meta.team,
      cubeId: check.cubeId,
      cubeLabel: check.cubeLabel,
      measures: check.measures,
    });
  }

  out.sort((a, b) => a.title.localeCompare(b.title, "de"));
  return out;
}

export interface AlertExecutionOutcome {
  delivery: AlertDeliveryRecord;
  triggered: boolean;
  measuredValue: number | null;
  summary: string | null;
}

/** Evaluates one `AlertRuleRecord` and dispatches via Webhook/Email when triggered or digest. */
export async function executeAlertRule(
  rule: AlertRuleRecord,
  triggerKind: AlertTriggerKind,
  now = new Date(),
): Promise<AlertExecutionOutcome> {
  const started = Date.now();
  const nowIso = now.toISOString();

  const recordFail = async (message: string, measuredValue: number | null = null): Promise<AlertExecutionOutcome> => {
    const delivery = await recordAlertExecution({
      rule,
      triggerKind,
      status: "failed",
      measuredValue,
      summary: null,
      errorMessage: message,
      durationMs: Math.max(0, Date.now() - started),
      nowIso,
    });
    return { delivery, triggered: false, measuredValue, summary: null };
  };

  try {
    const eligible = await validateAlertReportTarget(rule.reportSlug);
    if (!eligible.ok) return recordFail(eligible.error);

    const analysis = anyAnalysisFromMdx(eligible.content);
    let cubeResult;
    if (analysis) {
      const run = await runCubeForViewer(SYSTEM_NON_PERSONAL_VIEWER, analysis.cube, analysis.query);
      if (!run.ok) return recordFail(run.error);
      cubeResult = run.result;
    } else {
      const sqlReport = sqlReportFromMdx(eligible.content);
      if (!sqlReport) return recordFail("Keine auswertbare Abfrage im Report gefunden.");
      const run = await executeSqlForViewer(SYSTEM_NON_PERSONAL_VIEWER, sqlReport.sql, {
        skipRateLimit: true,
        label: eligible.title,
      });
      if (!run.ok) return recordFail(run.error);
      cubeResult = run.cubeResult;
    }

    const extracted = extractMetricValue(cubeResult, {
      measure: rule.condition?.measure,
      aggregate: rule.condition?.aggregate ?? "total",
    });

    const isTest = triggerKind === "test";
    const triggered =
      rule.kind === "digest"
        ? true
        : rule.condition
          ? evaluateThreshold(extracted.value, rule.condition.op, rule.condition.value)
          : false;

    const [brand, design] = await Promise.all([loadBrand(), loadDesign()]);
    const theme = await loadTheme(design);
    const cfg = getConfig();
    const formatted = formatAlertPayload({
      brandName: brand.name,
      accentColor: rule.kind === "threshold" ? "#d93025" : theme.light.link,
      copyright: brand.copyright,
      appUrl: cfg.APP_URL,
      rule,
      reportTitle: eligible.title,
      result: cubeResult,
      extracted,
      triggered,
      timestampIso: nowIso,
    });

    if (rule.kind === "threshold" && !isTest && !triggered) {
      const delivery = await recordAlertExecution({
        rule,
        triggerKind,
        status: "ok_no_trigger",
        measuredValue: extracted.value,
        summary: formatted.summary,
        errorMessage: null,
        durationMs: Math.max(0, Date.now() - started),
        nowIso,
      });
      return { delivery, triggered: false, measuredValue: extracted.value, summary: formatted.summary };
    }

    if (
      rule.kind === "threshold" &&
      triggerKind === "schedule" &&
      isInCooldown(rule.lastTriggeredAt, rule.condition?.cooldownMinutes, now)
    ) {
      const delivery = await recordAlertExecution({
        rule,
        triggerKind,
        status: "cooldown_skipped",
        measuredValue: extracted.value,
        summary: formatted.summary,
        errorMessage: null,
        durationMs: Math.max(0, Date.now() - started),
        nowIso,
      });
      return { delivery, triggered: false, measuredValue: extracted.value, summary: formatted.summary };
    }

    await deliverAlert(rule.channel, formatted);

    const delivery = await recordAlertExecution({
      rule,
      triggerKind,
      status: "sent",
      measuredValue: extracted.value,
      summary: formatted.summary,
      errorMessage: null,
      durationMs: Math.max(0, Date.now() - started),
      nowIso,
    });
    return { delivery, triggered: true, measuredValue: extracted.value, summary: formatted.summary };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return recordFail(msg);
  }
}

/** Evaluates all enabled scheduled alert & digest rules whose schedule slot is due. */
export async function runDueAlerts(
  workerId: string,
  now = new Date(),
): Promise<{ checked: number; executed: number; sent: number; failed: number }> {
  const rules = await listAlertRules();
  let checked = 0;
  let executed = 0;
  let sent = 0;
  let failed = 0;

  for (const rule of rules) {
    if (!rule.enabled) continue;
    checked++;
    if (!isScheduleDue(rule.schedule, rule.lastEvaluatedAt, now)) continue;
    executed++;
    const outcome = await executeAlertRule(rule, "schedule", now);
    if (outcome.delivery.status === "sent") sent++;
    if (outcome.delivery.status === "failed") failed++;
    console.info(
      JSON.stringify({
        event: "worker.alert.evaluated",
        workerId,
        ruleId: rule.id,
        ruleName: rule.name,
        kind: rule.kind,
        status: outcome.delivery.status,
        measuredValue: outcome.measuredValue,
        durationMs: outcome.delivery.durationMs,
      }),
    );
  }

  return { checked, executed, sent, failed };
}
