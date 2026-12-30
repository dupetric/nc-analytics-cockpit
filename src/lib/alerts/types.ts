/**
 * Pure schemas, types, and secret-masking helpers for Scheduled Digests & Threshold Alerts.
 *
 * PURE module: no `fs`, no `next/*`, importable from client, server, and scripts.
 */

import { z } from "zod";
import { parseCronExpression } from "@/lib/sync/cron";

export const ALERT_SECRET_MASK = "••••••••";

export const ALERT_KINDS = ["digest", "threshold"] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];

export const THRESHOLD_OPS = [">", ">=", "<", "<=", "="] as const;
export type ThresholdOp = (typeof THRESHOLD_OPS)[number];

export const THRESHOLD_AGGREGATES = ["total", "latest", "max", "min"] as const;
export type ThresholdAggregate = (typeof THRESHOLD_AGGREGATES)[number];

export const WEBHOOK_FORMATS = ["slack", "teams", "generic"] as const;
export type WebhookFormat = (typeof WEBHOOK_FORMATS)[number];

export const alertScheduleSchema = z
  .object({
    mode: z.enum(["hourly", "daily", "cron"]).default("daily"),
    /** HH:MM in UTC for `hourly` (uses minute) or `daily` (default "08:00"). */
    time: z
      .string()
      .regex(/^\d{1,2}:\d{2}$/, "Uhrzeit im Format HH:MM erwartet.")
      .optional(),
    /** Standard 5-field cron expression (`min hour dom month dow`) when `mode === "cron"`. */
    cron: z.string().trim().max(120).optional(),
  })
  .superRefine((val, ctx) => {
    if (val.mode === "cron") {
      if (!val.cron || !parseCronExpression(val.cron)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["cron"],
          message: "Ungültiger 5-Felder-Cron-Ausdruck (z. B. „0 8 * * 1“).",
        });
      }
    }
  });
export type AlertSchedule = z.infer<typeof alertScheduleSchema>;

export const thresholdConditionSchema = z.object({
  /** Measure column key to inspect (optional: defaults to first numeric column of report). */
  measure: z.string().trim().max(120).optional(),
  /** How to reduce the report grid into a single scalar value. */
  aggregate: z.enum(THRESHOLD_AGGREGATES).default("total"),
  op: z.enum(THRESHOLD_OPS).default(">"),
  value: z.number().finite(),
  /** Minimum minutes between consecutive alert firings (prevents spam, 0..10080). */
  cooldownMinutes: z.number().int().min(0).max(10_080).default(60),
});
export type ThresholdCondition = z.infer<typeof thresholdConditionSchema>;

const safeEmailSchema = z
  .string()
  .trim()
  .email("Ungültige E-Mail-Adresse.")
  .max(254)
  .refine((v) => !/[\r\n]/.test(v), "Ungültige Zeichen in E-Mail-Adresse.");

export const webhookChannelSchema = z.object({
  type: z.literal("webhook"),
  format: z.enum(WEBHOOK_FORMATS).default("slack"),
  url: z
    .string()
    .trim()
    .min(1, "Webhook-URL erforderlich.")
    .max(2048)
    .refine(
      (v) => v === ALERT_SECRET_MASK || /^https?:\/\/.+/.test(v),
      "Webhook-URL muss mit http:// oder https:// beginnen.",
    ),
  authHeader: z.string().trim().max(1024).optional(),
});

export const emailChannelSchema = z.object({
  type: z.literal("email"),
  to: z.array(safeEmailSchema).min(1, "Mindestens ein Empfänger erforderlich.").max(20),
  subjectPrefix: z
    .string()
    .trim()
    .max(60)
    .refine((v) => !/[\r\n]/.test(v), "Ungültige Zeichen im Betreff.")
    .optional(),
});

export const alertChannelSchema = z.discriminatedUnion("type", [
  webhookChannelSchema,
  emailChannelSchema,
]);
export type AlertChannel = z.infer<typeof alertChannelSchema>;

export const alertRuleInputSchema = z
  .object({
    name: z.string().trim().min(1, "Regelname erforderlich.").max(120),
    kind: z.enum(ALERT_KINDS),
    enabled: z.boolean().default(true),
    reportSlug: z.string().trim().regex(/^[a-z0-9-]{1,80}$/i, "Ungültiger Report-Slug."),
    schedule: alertScheduleSchema,
    condition: thresholdConditionSchema.nullable().optional(),
    channel: alertChannelSchema,
  })
  .superRefine((val, ctx) => {
    if (val.kind === "threshold" && !val.condition) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["condition"],
        message: "Schwellwert-Alarme erfordern eine Bedingung.",
      });
    }
  });
export type AlertRuleInput = z.infer<typeof alertRuleInputSchema>;

export interface AlertRuleRecord {
  id: number;
  name: string;
  kind: AlertKind;
  enabled: boolean;
  reportSlug: string;
  schedule: AlertSchedule;
  condition: ThresholdCondition | null;
  channel: AlertChannel;
  ownerSub: string;
  ownerName: string;
  lastEvaluatedAt: string | null;
  lastTriggeredAt: string | null;
  lastStatus: AlertDeliveryStatus | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export type AlertTriggerKind = "schedule" | "manual" | "test";
export type AlertDeliveryStatus = "sent" | "ok_no_trigger" | "cooldown_skipped" | "failed";

export interface AlertDeliveryRecord {
  id: number;
  ruleId: number | null;
  ruleName: string;
  kind: AlertKind;
  triggerKind: AlertTriggerKind;
  status: AlertDeliveryStatus;
  measuredValue: number | null;
  summary: string | null;
  errorMessage: string | null;
  durationMs: number;
  createdAt: string;
}

/**
 * Masks webhook URL secret path & auth header before returning an `AlertRuleRecord` to UI/API clients.
 * Preserves origin (e.g. `https://hooks.slack.com/••••••••`) for operator readability while hiding tokens.
 */
export function maskWebhookUrl(url: string): string {
  if (!url || url === ALERT_SECRET_MASK) return ALERT_SECRET_MASK;
  try {
    const parsed = new URL(url);
    return `${parsed.origin}/${ALERT_SECRET_MASK}`;
  } catch {
    return ALERT_SECRET_MASK;
  }
}

export function maskAlertRule(rule: AlertRuleRecord): AlertRuleRecord {
  if (rule.channel.type !== "webhook") return rule;
  return {
    ...rule,
    channel: {
      ...rule.channel,
      url: maskWebhookUrl(rule.channel.url),
      ...(rule.channel.authHeader ? { authHeader: ALERT_SECRET_MASK } : {}),
    },
  };
}
