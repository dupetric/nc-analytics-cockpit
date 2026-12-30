import "server-only";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "@/lib/atomic-write";
import { getConfig } from "@/lib/config";
import { getPool, isDatabaseConfigured, query } from "@/lib/db/pool";
import { decryptSecret, encryptSecret, isEncrypted } from "@/lib/secrets";
import {
  ALERT_SECRET_MASK,
  alertChannelSchema,
  alertScheduleSchema,
  thresholdConditionSchema,
  type AlertChannel,
  type AlertDeliveryRecord,
  type AlertDeliveryStatus,
  type AlertKind,
  type AlertRuleInput,
  type AlertRuleRecord,
  type AlertTriggerKind,
} from "./types";

/**
 * Dual-store repository for Scheduled Digests & Threshold Alerts:
 *   - PostgreSQL (`alert_rules` & `alert_deliveries`, Migration 0010) when `DATABASE_URL` is configured
 *   - Atomic JSON fallback (`DATA_MODEL_DIR/alerts-rules.json` & `alerts-deliveries.json`) otherwise
 *
 * Security: Webhook URLs and optional `authHeader` are encrypted at rest using AES-256-GCM
 * (`encryptSecret`) before writing to PostgreSQL or JSON, and decrypted only on the server
 * when executing or merging updates.
 */

const MAX_DELIVERIES_FILE = 500;

function rulesFile(): string {
  return path.resolve(process.cwd(), getConfig().DATA_MODEL_DIR, "alerts-rules.json");
}

function deliveriesFile(): string {
  return path.resolve(process.cwd(), getConfig().DATA_MODEL_DIR, "alerts-deliveries.json");
}

function encryptChannel(channel: AlertChannel): AlertChannel {
  if (channel.type !== "webhook") return channel;
  return {
    ...channel,
    url: encryptSecret(channel.url),
    ...(channel.authHeader ? { authHeader: encryptSecret(channel.authHeader) } : {}),
  };
}

function unsealSecret(value: string): string {
  if (!isEncrypted(value)) return value;
  return decryptSecret(value) ?? "";
}

function decryptChannel(channel: AlertChannel): AlertChannel {
  if (channel.type !== "webhook") return channel;
  return {
    ...channel,
    url: unsealSecret(channel.url),
    ...(channel.authHeader ? { authHeader: unsealSecret(channel.authHeader) } : {}),
  };
}

/** Resolves masked webhook URL/authHeader against existing stored channel on PUT updates. */
export function mergeMaskedAlertChannel(incoming: AlertChannel, existing?: AlertChannel): AlertChannel {
  if (incoming.type !== "webhook") return incoming;
  const prev = existing?.type === "webhook" ? existing : undefined;
  const url =
    incoming.url === ALERT_SECRET_MASK || incoming.url.endsWith(`/${ALERT_SECRET_MASK}`)
      ? (prev?.url ?? "")
      : incoming.url;
  const authHeader =
    incoming.authHeader === ALERT_SECRET_MASK
      ? prev?.authHeader
      : incoming.authHeader?.trim() || undefined;
  return {
    type: "webhook",
    format: incoming.format,
    url,
    ...(authHeader ? { authHeader } : {}),
  };
}

function decryptRawChannel(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const rec = raw as Record<string, unknown>;
  if (rec.type !== "webhook") return raw;
  return {
    ...rec,
    ...(typeof rec.url === "string" ? { url: unsealSecret(rec.url) } : {}),
    ...(typeof rec.authHeader === "string" ? { authHeader: unsealSecret(rec.authHeader) } : {}),
  };
}

function ruleFromRow(row: Record<string, unknown>): AlertRuleRecord | null {
  const sched = alertScheduleSchema.safeParse(row.schedule);
  const chan = alertChannelSchema.safeParse(decryptRawChannel(row.channel));
  if (!sched.success || !chan.success) return null;
  const cond = row.condition ? thresholdConditionSchema.safeParse(row.condition) : null;
  return {
    id: Number(row.id),
    name: String(row.name),
    kind: (row.kind === "threshold" ? "threshold" : "digest") as AlertKind,
    enabled: Boolean(row.enabled),
    reportSlug: String(row.report_slug),
    schedule: sched.data,
    condition: cond && cond.success ? cond.data : null,
    channel: chan.data,
    ownerSub: String(row.owner_sub ?? ""),
    ownerName: String(row.owner_name ?? ""),
    lastEvaluatedAt: row.last_evaluated_at ? new Date(String(row.last_evaluated_at)).toISOString() : null,
    lastTriggeredAt: row.last_triggered_at ? new Date(String(row.last_triggered_at)).toISOString() : null,
    lastStatus: row.last_status ? (String(row.last_status) as AlertDeliveryStatus) : null,
    lastError: row.last_error ? String(row.last_error) : null,
    createdAt: row.created_at ? new Date(String(row.created_at)).toISOString() : new Date().toISOString(),
    updatedAt: row.updated_at ? new Date(String(row.updated_at)).toISOString() : new Date().toISOString(),
  };
}

function deliveryFromRow(row: Record<string, unknown>): AlertDeliveryRecord {
  return {
    id: Number(row.id),
    ruleId: row.rule_id !== null && row.rule_id !== undefined ? Number(row.rule_id) : null,
    ruleName: String(row.rule_name),
    kind: (row.kind === "threshold" ? "threshold" : "digest") as AlertKind,
    triggerKind: (row.trigger_kind === "manual" || row.trigger_kind === "test"
      ? row.trigger_kind
      : "schedule") as AlertTriggerKind,
    status: String(row.status) as AlertDeliveryStatus,
    measuredValue:
      row.measured_value !== null && row.measured_value !== undefined ? Number(row.measured_value) : null,
    summary: row.summary ? String(row.summary) : null,
    errorMessage: row.error_message ? String(row.error_message) : null,
    durationMs: Number(row.duration_ms ?? 0),
    createdAt: row.created_at ? new Date(String(row.created_at)).toISOString() : new Date().toISOString(),
  };
}

async function readRulesFileRaw(): Promise<AlertRuleRecord[]> {
  try {
    const raw = JSON.parse((await readFile(rulesFile(), "utf8")).replace(/^\uFEFF/, "")) as unknown;
    if (!Array.isArray(raw)) return [];
    return raw as AlertRuleRecord[];
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error(JSON.stringify({ event: "alerts_rules_read_failed", error: String(err) }));
    }
    return [];
  }
}

async function writeRulesFileRaw(rules: AlertRuleRecord[]): Promise<void> {
  const target = rulesFile();
  await mkdir(path.dirname(target), { recursive: true });
  await writeFileAtomic(target, JSON.stringify(rules, null, 2));
}

async function readDeliveriesFileRaw(): Promise<AlertDeliveryRecord[]> {
  try {
    const raw = JSON.parse((await readFile(deliveriesFile(), "utf8")).replace(/^\uFEFF/, "")) as unknown;
    if (!Array.isArray(raw)) return [];
    return raw as AlertDeliveryRecord[];
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error(JSON.stringify({ event: "alerts_deliveries_read_failed", error: String(err) }));
    }
    return [];
  }
}

async function writeDeliveriesFileRaw(deliveries: AlertDeliveryRecord[]): Promise<void> {
  const target = deliveriesFile();
  await mkdir(path.dirname(target), { recursive: true });
  await writeFileAtomic(target, JSON.stringify(deliveries.slice(0, MAX_DELIVERIES_FILE), null, 2));
}

export async function listAlertRules(): Promise<AlertRuleRecord[]> {
  if (isDatabaseConfigured()) {
    const rows = await query<Record<string, unknown>>(
      `SELECT * FROM alert_rules ORDER BY id ASC`,
    );
    return rows.map(ruleFromRow).filter((r): r is AlertRuleRecord => r !== null);
  }
  const raw = await readRulesFileRaw();
  return raw.map((r) => ({ ...r, channel: decryptChannel(r.channel) }));
}

export async function getAlertRule(id: number): Promise<AlertRuleRecord | null> {
  if (isDatabaseConfigured()) {
    const rows = await query<Record<string, unknown>>(
      `SELECT * FROM alert_rules WHERE id = $1 LIMIT 1`,
      [id],
    );
    return rows[0] ? ruleFromRow(rows[0]) : null;
  }
  return (await listAlertRules()).find((r) => r.id === id) ?? null;
}

export async function createAlertRule(
  input: AlertRuleInput,
  owner: { sub: string; name: string },
): Promise<AlertRuleRecord> {
  const now = new Date().toISOString();
  const storedChannel = encryptChannel(input.channel);
  const condition = input.kind === "threshold" ? (input.condition ?? null) : null;

  if (isDatabaseConfigured()) {
    const res = await getPool().query(
      `INSERT INTO alert_rules (name, kind, enabled, report_slug, schedule, condition, channel, owner_sub, owner_name, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8, $9, $10, $10)
       RETURNING *`,
      [
        input.name,
        input.kind,
        input.enabled,
        input.reportSlug,
        JSON.stringify(input.schedule),
        condition ? JSON.stringify(condition) : null,
        JSON.stringify(storedChannel),
        owner.sub,
        owner.name,
        now,
      ],
    );
    return ruleFromRow(res.rows[0] as Record<string, unknown>)!;
  }

  const raw = await readRulesFileRaw();
  const nextId = raw.reduce((m, r) => Math.max(m, r.id), 0) + 1;
  const stored: AlertRuleRecord = {
    id: nextId,
    name: input.name,
    kind: input.kind,
    enabled: input.enabled,
    reportSlug: input.reportSlug,
    schedule: input.schedule,
    condition,
    channel: storedChannel,
    ownerSub: owner.sub,
    ownerName: owner.name,
    lastEvaluatedAt: null,
    lastTriggeredAt: null,
    lastStatus: null,
    lastError: null,
    createdAt: now,
    updatedAt: now,
  };
  await writeRulesFileRaw([...raw, stored]);
  return { ...stored, channel: input.channel };
}

export async function updateAlertRule(
  id: number,
  patch: Partial<AlertRuleInput>,
): Promise<AlertRuleRecord | null> {
  const current = await getAlertRule(id);
  if (!current) return null;

  const nextKind = patch.kind ?? current.kind;
  const nextChannel = patch.channel ? mergeMaskedAlertChannel(patch.channel, current.channel) : current.channel;
  const nextCondition =
    nextKind === "threshold"
      ? (patch.condition !== undefined ? patch.condition : current.condition)
      : null;
  const now = new Date().toISOString();
  const storedChannel = encryptChannel(nextChannel);

  if (isDatabaseConfigured()) {
    const res = await getPool().query(
      `UPDATE alert_rules
       SET name = $2, kind = $3, enabled = $4, report_slug = $5,
           schedule = $6::jsonb, condition = $7::jsonb, channel = $8::jsonb, updated_at = $9
       WHERE id = $1
       RETURNING *`,
      [
        id,
        patch.name ?? current.name,
        nextKind,
        patch.enabled ?? current.enabled,
        patch.reportSlug ?? current.reportSlug,
        JSON.stringify(patch.schedule ?? current.schedule),
        nextCondition ? JSON.stringify(nextCondition) : null,
        JSON.stringify(storedChannel),
        now,
      ],
    );
    return res.rows[0] ? ruleFromRow(res.rows[0] as Record<string, unknown>) : null;
  }

  const raw = await readRulesFileRaw();
  const updated: AlertRuleRecord = {
    ...current,
    name: patch.name ?? current.name,
    kind: nextKind,
    enabled: patch.enabled ?? current.enabled,
    reportSlug: patch.reportSlug ?? current.reportSlug,
    schedule: patch.schedule ?? current.schedule,
    condition: nextCondition,
    channel: storedChannel,
    updatedAt: now,
  };
  await writeRulesFileRaw(raw.map((r) => (r.id === id ? updated : r)));
  return { ...updated, channel: nextChannel };
}

export async function deleteAlertRule(id: number): Promise<boolean> {
  if (isDatabaseConfigured()) {
    const res = await getPool().query(`DELETE FROM alert_rules WHERE id = $1`, [id]);
    return (res.rowCount ?? 0) > 0;
  }
  const raw = await readRulesFileRaw();
  const next = raw.filter((r) => r.id !== id);
  if (next.length === raw.length) return false;
  await writeRulesFileRaw(next);
  return true;
}

export async function recordAlertExecution(opts: {
  rule: AlertRuleRecord;
  triggerKind: AlertTriggerKind;
  status: AlertDeliveryStatus;
  measuredValue: number | null;
  summary: string | null;
  errorMessage: string | null;
  durationMs: number;
  nowIso: string;
}): Promise<AlertDeliveryRecord> {
  const { rule, triggerKind, status, measuredValue, summary, errorMessage, durationMs, nowIso } = opts;
  const triggered = status === "sent" && triggerKind !== "test";

  if (isDatabaseConfigured()) {
    const pool = getPool();
    await pool.query(
      `UPDATE alert_rules
       SET last_evaluated_at = $2,
           last_triggered_at = CASE WHEN $3 THEN $2 ELSE last_triggered_at END,
           last_status = $4,
           last_error = $5,
           updated_at = $2
       WHERE id = $1`,
      [rule.id, nowIso, triggered, status, errorMessage],
    );
    const res = await pool.query(
      `INSERT INTO alert_deliveries (rule_id, rule_name, kind, trigger_kind, status, measured_value, summary, error_message, duration_ms, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING *`,
      [
        rule.id,
        rule.name,
        rule.kind,
        triggerKind,
        status,
        measuredValue,
        summary,
        errorMessage,
        durationMs,
        nowIso,
      ],
    );
    return deliveryFromRow(res.rows[0] as Record<string, unknown>);
  }

  // Update rule state in file store
  const rawRules = await readRulesFileRaw();
  await writeRulesFileRaw(
    rawRules.map((r) =>
      r.id === rule.id
        ? {
            ...r,
            lastEvaluatedAt: nowIso,
            ...(triggered ? { lastTriggeredAt: nowIso } : {}),
            lastStatus: status,
            lastError: errorMessage,
            updatedAt: nowIso,
          }
        : r,
    ),
  );

  const rawDeliv = await readDeliveriesFileRaw();
  const nextId = rawDeliv.reduce((m, d) => Math.max(m, d.id), 0) + 1;
  const entry: AlertDeliveryRecord = {
    id: nextId,
    ruleId: rule.id,
    ruleName: rule.name,
    kind: rule.kind,
    triggerKind,
    status,
    measuredValue,
    summary,
    errorMessage,
    durationMs,
    createdAt: nowIso,
  };
  await writeDeliveriesFileRaw([entry, ...rawDeliv]);
  return entry;
}

export async function listAlertDeliveries(limit = 50): Promise<AlertDeliveryRecord[]> {
  const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
  if (isDatabaseConfigured()) {
    const rows = await query<Record<string, unknown>>(
      `SELECT * FROM alert_deliveries ORDER BY created_at DESC, id DESC LIMIT $1`,
      [safeLimit],
    );
    return rows.map(deliveryFromRow);
  }
  const raw = await readDeliveriesFileRaw();
  return raw.slice(0, safeLimit);
}
