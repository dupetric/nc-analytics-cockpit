import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "./atomic-write";
import { getConfig } from "./config";
import { getPool, isDatabaseConfigured, query } from "./db/pool";

/*
 * Governance audit log (M5, BetrVG §87(1) Nr. 6 compliant):
 * Records administrative, security, and authentication events only.
 * Never throws, guarantees a non-empty `actor_sub`, and recursively strips/redacts
 * secret-looking keys from `meta`. Uses PostgreSQL `audit_logs` when configured,
 * otherwise an atomic ring buffer (max 500 entries) at `SETTINGS_DIR/audit.json`.
 */

export const AUDIT_FILE_MAX_ENTRIES = 500;
export const AUDIT_DEFAULT_LIMIT = 100;
export const AUDIT_MAX_LIMIT = 500;

export type AuditOutcome = "ok" | "denied" | "error";

export type AuditEntry = {
  actorSub: string;
  actorName?: string | null;
  action: string;
  targetType?: string | null;
  targetId?: string | number | null;
  outcome?: AuditOutcome;
  meta?: Record<string, unknown>;
};

export type AuditLogRecord = {
  id: number;
  createdAt: string;
  actorSub: string;
  actorName: string | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  outcome: string;
  meta: Record<string, unknown>;
};

const SECRET_KEY_RE =
  /(password|pass|passwd|pwd|token|secret|api[-_]?key|client[-_]?secret|authorization|cookie|private[-_]?key|credential|session|set-cookie)/i;
const SECRET_VALUE_RE = /^(Bearer\s+\S+|pcp_[A-Za-z0-9_-]+|enc:v\d+:)/i;
const URL_CREDENTIAL_RE = /(https?|postgres(?:ql)?|clickhouse|mysql|redis|amqp):\/\/[^:\s/@]+:[^@\s/]+@/gi;
const REDACTED = "[REDACTED]";
const MAX_META_DEPTH = 8;

function auditFile(): string {
  return path.resolve(process.cwd(), getConfig().SETTINGS_DIR, "audit.json");
}

function sanitizeValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    if (SECRET_VALUE_RE.test(value.trim())) return REDACTED;
    return value.replace(URL_CREDENTIAL_RE, "$1://***:***@");
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : undefined;
  if (typeof value !== "object") return String(value);
  if (depth >= MAX_META_DEPTH) return "[Truncated]";
  if (seen.has(value)) return "[Circular]";
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, depth + 1, seen));
  }

  const record = value as Record<string, unknown>;
  const headerName = typeof record.name === "string" ? record.name : typeof record.key === "string" ? record.key : undefined;
  const sensitiveNamedRow = Boolean(headerName && SECRET_KEY_RE.test(headerName) && "value" in record);

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) {
    if (v === undefined) continue;
    if (SECRET_KEY_RE.test(k) || (sensitiveNamedRow && k === "value")) {
      out[k] = REDACTED;
      continue;
    }
    out[k] = sanitizeValue(v, depth + 1, seen);
  }
  return out;
}

/** Recursively redacts secret-looking keys and token-shaped strings from audit metadata. */
export function redactAuditMeta(meta: unknown): Record<string, unknown> {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return {};
  const cleaned = sanitizeValue(meta, 0, new WeakSet());
  return cleaned && typeof cleaned === "object" && !Array.isArray(cleaned)
    ? (cleaned as Record<string, unknown>)
    : {};
}

function normalizeRecord(raw: unknown): AuditLogRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Partial<AuditLogRecord>;
  if (typeof r.action !== "string" || !r.action) return null;
  return {
    id: typeof r.id === "number" && Number.isFinite(r.id) ? r.id : Number(r.id) || 0,
    createdAt: typeof r.createdAt === "string" ? r.createdAt : new Date().toISOString(),
    actorSub: typeof r.actorSub === "string" && r.actorSub.trim() ? r.actorSub.trim() : "anonymous",
    actorName: typeof r.actorName === "string" ? r.actorName : null,
    action: r.action,
    targetType: typeof r.targetType === "string" ? r.targetType : null,
    targetId: typeof r.targetId === "string" ? r.targetId : null,
    outcome: typeof r.outcome === "string" ? r.outcome : "ok",
    meta: redactAuditMeta(r.meta),
  };
}

async function readAuditFile(): Promise<AuditLogRecord[]> {
  try {
    const raw = JSON.parse(await readFile(auditFile(), "utf8")) as unknown;
    if (!Array.isArray(raw)) return [];
    return raw.map(normalizeRecord).filter((r): r is AuditLogRecord => r !== null);
  } catch {
    return [];
  }
}

let fileQueue: Promise<void> = Promise.resolve();

function enqueueFileWrite(fn: () => Promise<void>): Promise<void> {
  const next = fileQueue.then(fn, fn);
  fileQueue = next.catch(() => undefined);
  return next;
}

/**
 * Records a governance/security audit event. Never throws so business actions
 * are never broken by audit storage errors.
 */
export async function recordAudit(entry: AuditEntry): Promise<void> {
  try {
    const actorSub = String(entry.actorSub ?? "").trim().slice(0, 256) || "anonymous";
    const actorName =
      entry.actorName !== undefined && entry.actorName !== null
        ? String(entry.actorName).trim().slice(0, 256) || null
        : null;
    const action = String(entry.action ?? "").trim().slice(0, 128) || "unknown";
    const targetType =
      entry.targetType !== undefined && entry.targetType !== null
        ? String(entry.targetType).trim().slice(0, 64) || null
        : null;
    const targetId =
      entry.targetId !== undefined && entry.targetId !== null
        ? String(entry.targetId).trim().slice(0, 256) || null
        : null;
    const outcome: AuditOutcome =
      entry.outcome === "denied" || entry.outcome === "error" ? entry.outcome : "ok";
    const meta = redactAuditMeta(entry.meta ?? {});

    if (isDatabaseConfigured()) {
      await getPool().query(
        `INSERT INTO audit_logs (actor_sub, actor_name, action, target_type, target_id, outcome, meta)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
        [actorSub, actorName, action, targetType, targetId, outcome, JSON.stringify(meta)],
      );
      return;
    }

    await enqueueFileWrite(async () => {
      const file = auditFile();
      const existing = await readAuditFile();
      const maxId = existing.reduce((max, item) => Math.max(max, item.id), 0);
      const record: AuditLogRecord = {
        id: maxId + 1,
        createdAt: new Date().toISOString(),
        actorSub,
        actorName,
        action,
        targetType,
        targetId,
        outcome,
        meta,
      };
      const next = [...existing, record].slice(-AUDIT_FILE_MAX_ENTRIES);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFileAtomic(file, JSON.stringify(next, null, 2));
    });
  } catch (err) {
    console.error(JSON.stringify({ event: "audit_write_failed", error: err instanceof Error ? err.message : String(err) }));
  }
}

export function clampAuditLimit(rawLimit: unknown): number {
  const n = typeof rawLimit === "number" ? rawLimit : typeof rawLimit === "string" ? Number(rawLimit) : NaN;
  if (!Number.isFinite(n)) return AUDIT_DEFAULT_LIMIT;
  return Math.max(1, Math.min(AUDIT_MAX_LIMIT, Math.trunc(n)));
}

export async function listAuditLogs(options?: {
  action?: string | null;
  limit?: number;
}): Promise<AuditLogRecord[]> {
  const action = options?.action?.trim() || "";
  const limit = clampAuditLimit(options?.limit);

  if (isDatabaseConfigured()) {
    const rows = action
      ? await query<{
          id: string | number;
          created_at: Date | string;
          actor_sub: string;
          actor_name: string | null;
          action: string;
          target_type: string | null;
          target_id: string | null;
          outcome: string;
          meta: unknown;
        }>(
          `SELECT id, created_at, actor_sub, actor_name, action, target_type, target_id, outcome, meta
             FROM audit_logs
            WHERE action = $1
            ORDER BY created_at DESC, id DESC
            LIMIT $2`,
          [action, limit],
        )
      : await query<{
          id: string | number;
          created_at: Date | string;
          actor_sub: string;
          actor_name: string | null;
          action: string;
          target_type: string | null;
          target_id: string | null;
          outcome: string;
          meta: unknown;
        }>(
          `SELECT id, created_at, actor_sub, actor_name, action, target_type, target_id, outcome, meta
             FROM audit_logs
            ORDER BY created_at DESC, id DESC
            LIMIT $1`,
          [limit],
        );

    return rows.map((r) => ({
      id: Number(r.id),
      createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
      actorSub: r.actor_sub,
      actorName: r.actor_name ?? null,
      action: r.action,
      targetType: r.target_type ?? null,
      targetId: r.target_id ?? null,
      outcome: r.outcome,
      meta: redactAuditMeta(r.meta),
    }));
  }

  const all = await readAuditFile();
  const filtered = action ? all.filter((r) => r.action === action) : all;
  return [...filtered]
    .sort((a, b) => {
      const cmp = b.createdAt.localeCompare(a.createdAt);
      return cmp !== 0 ? cmp : b.id - a.id;
    })
    .slice(0, limit);
}

function csvCell(raw: string): string {
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return /[";\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** Formats audit log entries as Excel-safe UTF-8 CSV (`;` delimiter, formula injection guarded). */
export function auditLogsToCsv(entries: readonly AuditLogRecord[]): string {
  const header = ["Zeitpunkt", "Akteur", "Name", "Aktion", "Zieltyp", "Ziel-ID", "Ergebnis", "Details"];
  const lines = [
    header.map(csvCell).join(";"),
    ...entries.map((e) =>
      [
        e.createdAt,
        e.actorSub,
        e.actorName ?? "",
        e.action,
        e.targetType ?? "",
        e.targetId ?? "",
        e.outcome,
        JSON.stringify(e.meta ?? {}),
      ]
        .map(csvCell)
        .join(";"),
    ),
  ];
  return `\uFEFF${lines.join("\r\n")}\r\n`;
}
