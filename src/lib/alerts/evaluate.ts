/**
 * Pure metric extraction, threshold evaluation, cooldown checks, and multi-channel
 * payload formatting (Slack Block Kit, MS Teams MessageCard, Generic JSON, Email).
 *
 * PURE module: no `fs`, no network, no `next/*`, importable from client, server, and scripts.
 */

import type { CubeResult } from "@/lib/cube/engine";
import { renderAlertEmailHtml } from "@/lib/export/brief";
import type { AlertRuleRecord, ThresholdCondition, ThresholdOp } from "./types";

export interface ExtractedMetric {
  value: number | null;
  measureKey: string;
  measureLabel: string;
  unit?: string;
  decimals?: number;
  rowLabel?: string;
}

/** Extracts a single scalar KPI value from a `CubeResult` according to `cond`. */
export function extractMetricValue(
  result: CubeResult,
  cond: Pick<ThresholdCondition, "measure" | "aggregate">,
): ExtractedMetric {
  const metas = result.columnMeta;
  let colIdx = -1;
  if (cond.measure) {
    colIdx = metas.findIndex((m) => m.measure === cond.measure || m.label === cond.measure);
    if (colIdx < 0) {
      colIdx = result.columns.findIndex((c) => c === cond.measure);
    }
  }
  if (colIdx < 0) colIdx = 0;

  const meta = metas[colIdx];
  const measureKey = meta?.measure ?? result.columns[colIdx] ?? "value";
  const measureLabel = meta?.measureLabel ?? meta?.label ?? measureKey;
  const unit = meta?.unit;
  const decimals = meta?.decimals;

  const rowValues: { val: number; label: string }[] = [];
  for (const row of result.rows) {
    const v = row.values[colIdx];
    if (typeof v === "number" && Number.isFinite(v)) {
      rowValues.push({ val: v, label: row.label });
    }
  }

  if (cond.aggregate === "total") {
    const t = result.totals[colIdx];
    if (typeof t === "number" && Number.isFinite(t)) {
      return { value: t, measureKey, measureLabel, unit, decimals };
    }
    if (rowValues.length === 0) return { value: null, measureKey, measureLabel, unit, decimals };
    const sum = rowValues.reduce((acc, r) => acc + r.val, 0);
    return { value: sum, measureKey, measureLabel, unit, decimals };
  }

  if (rowValues.length === 0) {
    return { value: null, measureKey, measureLabel, unit, decimals };
  }

  if (cond.aggregate === "latest") {
    const last = rowValues[rowValues.length - 1]!;
    return { value: last.val, measureKey, measureLabel, unit, decimals, rowLabel: last.label };
  }

  if (cond.aggregate === "max") {
    let best = rowValues[0]!;
    for (const r of rowValues) {
      if (r.val > best.val) best = r;
    }
    return { value: best.val, measureKey, measureLabel, unit, decimals, rowLabel: best.label };
  }

  // min
  let best = rowValues[0]!;
  for (const r of rowValues) {
    if (r.val < best.val) best = r;
  }
  return { value: best.val, measureKey, measureLabel, unit, decimals, rowLabel: best.label };
}

/** Evaluates a numeric threshold predicate (`null` never triggers). */
export function evaluateThreshold(value: number | null, op: ThresholdOp, threshold: number): boolean {
  if (value === null || !Number.isFinite(value) || !Number.isFinite(threshold)) return false;
  switch (op) {
    case ">":
      return value > threshold;
    case ">=":
      return value >= threshold;
    case "<":
      return value < threshold;
    case "<=":
      return value <= threshold;
    case "=":
      return Math.abs(value - threshold) <= 1e-9;
  }
}

/** True when the rule already fired within its `cooldownMinutes` window. */
export function isInCooldown(
  lastTriggeredAt: string | null | undefined,
  cooldownMinutes: number | undefined,
  now = new Date(),
): boolean {
  if (!lastTriggeredAt || !cooldownMinutes || cooldownMinutes <= 0) return false;
  const lastMs = new Date(lastTriggeredAt).getTime();
  if (!Number.isFinite(lastMs)) return false;
  return now.getTime() - lastMs < cooldownMinutes * 60_000;
}

function fmtNum(v: number | null, decimals?: number, unit?: string): string {
  if (v === null || !Number.isFinite(v)) return "–";
  const d = decimals ?? (Number.isInteger(v) ? 0 : 1);
  const s = v.toLocaleString("de-DE", { minimumFractionDigits: d, maximumFractionDigits: d });
  return unit ? `${s} ${unit}` : s;
}

/** Strips CR/LF to prevent email header injection. */
export function sanitizeSingleLine(text: string): string {
  return text.replace(/[\r\n]+/g, " ").trim();
}

export interface FormattedAlertDelivery {
  summary: string;
  subject: string;
  textBody: string;
  htmlBody?: string;
  webhookJson: Record<string, unknown>;
}

/** Formats Slack Block Kit, MS Teams MessageCard, Generic JSON, and Email (text + branded HTML) payloads. */
export function formatAlertPayload(opts: {
  brandName: string;
  accentColor?: string;
  copyright?: string;
  appUrl: string;
  rule: Pick<AlertRuleRecord, "id" | "name" | "kind" | "reportSlug" | "condition" | "channel">;
  reportTitle: string;
  result: CubeResult;
  extracted: ExtractedMetric;
  triggered: boolean;
  timestampIso: string;
}): FormattedAlertDelivery {
  const { brandName, accentColor, copyright, appUrl, rule, reportTitle, result, extracted, triggered, timestampIso } = opts;
  const reportUrl = `${appUrl.replace(/\/+$/, "")}/reports/${encodeURIComponent(rule.reportSlug)}`;
  const valText = fmtNum(extracted.value, extracted.decimals, extracted.unit);
  const prefix =
    rule.channel.type === "email" && rule.channel.subjectPrefix
      ? `${sanitizeSingleLine(rule.channel.subjectPrefix)} `
      : "";

  const headline =
    rule.kind === "threshold" && rule.condition
      ? `${rule.name}: ${extracted.measureLabel} = ${valText}${extracted.rowLabel ? ` (${extracted.rowLabel})` : ""} [Regel: ${rule.condition.op} ${fmtNum(rule.condition.value, extracted.decimals, extracted.unit)}]`
      : `${rule.name}: ${reportTitle} (${extracted.measureLabel}: ${valText})`;

  const summary = sanitizeSingleLine(headline);
  const subject = sanitizeSingleLine(`${prefix}[${brandName}] ${rule.kind === "threshold" ? "Alert" : "Digest"}: ${rule.name}`);

  // Build compact top-5 rows preview
  const previewRows = result.rows.slice(0, 6).map((r) => {
    const v = fmtNum(r.values[0] ?? null, result.columnMeta[0]?.decimals, result.columnMeta[0]?.unit);
    return { label: r.label, value: v, raw: r.values[0] ?? null };
  });
  const totalSummary = result.columnMeta.slice(0, 4).map((m, i) => ({
    label: m.label,
    value: fmtNum(result.totals[i] ?? null, m.decimals, m.unit),
    raw: result.totals[i] ?? null,
  }));

  const textLines = [
    `${brandName} — ${rule.kind === "threshold" ? "Schwellwert-Alarm" : "Report-Digest"}`,
    `Regel: ${rule.name}`,
    `Report: ${reportTitle}`,
    `Ergebnis: ${extracted.measureLabel} = ${valText}${extracted.rowLabel ? ` (${extracted.rowLabel})` : ""}`,
    ...(rule.kind === "threshold" && rule.condition
      ? [`Bedingung: ${rule.condition.aggregate} ${rule.condition.op} ${fmtNum(rule.condition.value, extracted.decimals, extracted.unit)}`]
      : []),
    "",
    ...(previewRows.length > 0
      ? ["Auszug (Top-Zeilen):", ...previewRows.map((r) => `  • ${r.label}: ${r.value}`), ""]
      : []),
    `Report öffnen: ${reportUrl}`,
    `Zeitpunkt (UTC): ${timestampIso}`,
  ];
  const textBody = textLines.join("\n");

  const format = rule.channel.type === "webhook" ? rule.channel.format : "generic";

  let webhookJson: Record<string, unknown>;
  if (format === "slack") {
    const rowBlockText =
      previewRows.length > 0
        ? previewRows.map((r) => `• *${r.label}*: \`${r.value}\``).join("\n")
        : "_Keine Einzelzeilen vorhanden._";
    webhookJson = {
      text: summary,
      blocks: [
        {
          type: "header",
          text: {
            type: "plain_text",
            text: `${rule.kind === "threshold" ? "Alert" : "Digest"}: ${rule.name}`.slice(0, 150),
            emoji: false,
          },
        },
        {
          type: "section",
          fields: [
            { type: "mrkdwn", text: `*Report:*\n<${reportUrl}|${reportTitle}>` },
            { type: "mrkdwn", text: `*${extracted.measureLabel}:*\n\`${valText}\`${extracted.rowLabel ? ` (${extracted.rowLabel})` : ""}` },
          ],
        },
        {
          type: "section",
          text: { type: "mrkdwn", text: rowBlockText },
        },
        {
          type: "context",
          elements: [
            { type: "mrkdwn", text: `${brandName} · ${timestampIso}` },
          ],
        },
      ],
    };
  } else if (format === "teams") {
    webhookJson = {
      "@type": "MessageCard",
      "@context": "http://schema.org/extensions",
      themeColor: rule.kind === "threshold" ? "D93025" : "0078D4",
      summary,
      title: `${brandName} — ${rule.name}`,
      sections: [
        {
          activityTitle: reportTitle,
          facts: [
            { name: extracted.measureLabel, value: `${valText}${extracted.rowLabel ? ` (${extracted.rowLabel})` : ""}` },
            ...previewRows.slice(0, 4).map((r) => ({ name: r.label, value: r.value })),
          ],
          markdown: true,
        },
      ],
      potentialAction: [
        {
          "@type": "OpenUri",
          name: "Report öffnen",
          targets: [{ os: "default", uri: reportUrl }],
        },
      ],
    };
  } else {
    webhookJson = {
      event: rule.kind === "threshold" ? "cockpit.alert.threshold" : "cockpit.alert.digest",
      brand: brandName,
      timestamp: timestampIso,
      triggered,
      rule: {
        id: rule.id,
        name: rule.name,
        kind: rule.kind,
        reportSlug: rule.reportSlug,
        condition: rule.condition,
      },
      report: {
        slug: rule.reportSlug,
        title: reportTitle,
        url: reportUrl,
      },
      metric: {
        key: extracted.measureKey,
        label: extracted.measureLabel,
        value: extracted.value,
        formatted: valText,
        rowLabel: extracted.rowLabel ?? null,
      },
      totals: totalSummary,
      rows: previewRows,
    };
  }

  const conditionText =
    rule.kind === "threshold" && rule.condition
      ? `Bedingung: ${rule.condition.aggregate} ${rule.condition.op} ${fmtNum(rule.condition.value, extracted.decimals, extracted.unit)}`
      : undefined;

  const htmlBody = renderAlertEmailHtml({
    brandName,
    accentColor: accentColor ?? (rule.kind === "threshold" ? "#d93025" : "#2563eb"),
    kind: rule.kind,
    ruleName: rule.name,
    reportTitle,
    measureLabel: extracted.measureLabel,
    formattedValue: valText,
    rowLabel: extracted.rowLabel,
    conditionText,
    rows: previewRows.map((r) => ({ label: r.label, value: r.value })),
    reportUrl,
    timestampIso,
    copyright,
  });

  return { summary, subject, textBody, htmlBody, webhookJson };
}
