import type { SourceSchedule } from "@/lib/source-types";

/**
 * Pure schedule & standard 5-field cron evaluator (zero external dependencies).
 *
 * Supports:
 *   - `mode: "manual"`  -> never due automatically
 *   - `mode: "hourly"`  -> due once every hour (at minute parsed from `time` or `:00`)
 *   - `mode: "daily"`   -> due once per day after `time` ("HH:MM", default "02:00")
 *   - `mode: "cron"`    -> standard 5-field cron: `minute hour dayOfMonth month dayOfWeek`
 *                              Supports `*`, `* / step`, `a-b`, `a-b/step`, `a,b,c`, and `7` == `0` (Sunday).
 */

function parseCronField(expr: string, min: number, max: number, normalizeSevenToZero = false): Set<number> | null {
  const out = new Set<number>();
  const parts = expr.split(",").map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return null;

  for (const part of parts) {
    const [rangePart, stepPart] = part.split("/");
    const step = stepPart !== undefined ? Number.parseInt(stepPart, 10) : 1;
    if (!Number.isInteger(step) || step <= 0) return null;

    let start: number;
    let end: number;
    if (rangePart === "*") {
      start = min;
      end = max;
    } else if (rangePart.includes("-")) {
      const [aStr, bStr] = rangePart.split("-");
      start = Number.parseInt(aStr ?? "", 10);
      end = Number.parseInt(bStr ?? "", 10);
      if (!Number.isInteger(start) || !Number.isInteger(end) || start > end) return null;
    } else {
      const n = Number.parseInt(rangePart ?? "", 10);
      if (!Number.isInteger(n)) return null;
      start = n;
      end = stepPart !== undefined ? max : n;
    }

    const effectiveMax = normalizeSevenToZero ? Math.max(max, 7) : max;
    if (start < min || end > effectiveMax) return null;

    for (let v = start; v <= end; v += step) {
      out.add(normalizeSevenToZero && v === 7 ? 0 : v);
    }
  }
  return out.size > 0 ? out : null;
}

export interface ParsedCron {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domWildcard: boolean;
  dowWildcard: boolean;
}

/** Parses a 5-field cron expression (`min hour dom month dow`). Returns null if invalid. */
export function parseCronExpression(expression: string): ParsedCron | null {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const [minF, hourF, domF, monF, dowF] = fields as [string, string, string, string, string];
  const minutes = parseCronField(minF, 0, 59);
  const hours = parseCronField(hourF, 0, 23);
  const daysOfMonth = parseCronField(domF, 1, 31);
  const months = parseCronField(monF, 1, 12);
  const daysOfWeek = parseCronField(dowF, 0, 6, true);
  if (!minutes || !hours || !daysOfMonth || !months || !daysOfWeek) return null;
  return {
    minutes,
    hours,
    daysOfMonth,
    months,
    daysOfWeek,
    domWildcard: domF === "*",
    dowWildcard: dowF === "*",
  };
}

/** Checks whether a UTC Date matches a parsed 5-field cron expression. */
export function cronMatchesDate(cron: ParsedCron, date: Date): boolean {
  if (!cron.minutes.has(date.getUTCMinutes())) return false;
  if (!cron.hours.has(date.getUTCHours())) return false;
  if (!cron.months.has(date.getUTCMonth() + 1)) return false;

  const domMatch = cron.daysOfMonth.has(date.getUTCDate());
  const dowMatch = cron.daysOfWeek.has(date.getUTCDay());
  if (cron.domWildcard && cron.dowWildcard) return true;
  if (cron.domWildcard) return dowMatch;
  if (cron.dowWildcard) return domMatch;
  return domMatch || dowMatch;
}

/**
 * Finds the most recent UTC minute <= `now` (searching up to 35 days back) that matches `cron`.
 * Returns null if no match exists within 35 days.
 */
export function latestCronTick(cron: ParsedCron, now: Date): Date | null {
  const cursor = new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
      now.getUTCHours(),
      now.getUTCMinutes(),
      0,
      0,
    ),
  );
  // Step minute-by-minute across at most 35 days (fast: skips non-matching hours/days directly)
  const limitMs = cursor.getTime() - 35 * 24 * 60 * 60 * 1000;
  while (cursor.getTime() >= limitMs) {
    if (!cron.months.has(cursor.getUTCMonth() + 1)) {
      cursor.setUTCDate(0);
      cursor.setUTCHours(23, 59, 0, 0);
      continue;
    }
    const domMatch = cron.daysOfMonth.has(cursor.getUTCDate());
    const dowMatch = cron.daysOfWeek.has(cursor.getUTCDay());
    const dayOk =
      (cron.domWildcard && cron.dowWildcard) ||
      (cron.domWildcard && dowMatch) ||
      (cron.dowWildcard && domMatch) ||
      (!cron.domWildcard && !cron.dowWildcard && (domMatch || dowMatch));
    if (!dayOk) {
      cursor.setUTCDate(cursor.getUTCDate() - 1);
      cursor.setUTCHours(23, 59, 0, 0);
      continue;
    }
    if (!cron.hours.has(cursor.getUTCHours())) {
      cursor.setUTCHours(cursor.getUTCHours() - 1, 59, 0, 0);
      continue;
    }
    if (cron.minutes.has(cursor.getUTCMinutes())) {
      return cursor;
    }
    cursor.setUTCMinutes(cursor.getUTCMinutes() - 1);
  }
  return null;
}

function parseTimeHm(time?: string): { hour: number; minute: number } {
  const m = /^(\d{1,2}):(\d{2})$/.exec((time ?? "").trim());
  if (!m) return { hour: 2, minute: 0 };
  const hour = Math.max(0, Math.min(23, Number.parseInt(m[1]!, 10)));
  const minute = Math.max(0, Math.min(59, Number.parseInt(m[2]!, 10)));
  return { hour, minute };
}

/**
 * Determines whether a configured `SourceSchedule` is due at `now` given `lastRunAt`.
 * Guarantees at-most-once execution per scheduled slot (idempotent across worker polls).
 */
export function isScheduleDue(
  schedule: SourceSchedule | undefined,
  lastRunAt: Date | string | null | undefined,
  now: Date = new Date(),
): boolean {
  if (!schedule || schedule.mode === "manual") return false;
  const lastMs = lastRunAt ? new Date(lastRunAt).getTime() : Number.NaN;
  const hasLast = Number.isFinite(lastMs);

  if (schedule.mode === "hourly") {
    const { minute } = parseTimeHm(schedule.time ?? "00:00");
    const slot = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours(), minute, 0, 0),
    );
    if (slot.getTime() > now.getTime()) {
      slot.setUTCHours(slot.getUTCHours() - 1);
    }
    return !hasLast || lastMs < slot.getTime();
  }

  if (schedule.mode === "daily") {
    const { hour, minute } = parseTimeHm(schedule.time ?? "02:00");
    const slot = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hour, minute, 0, 0),
    );
    if (slot.getTime() > now.getTime()) {
      slot.setUTCDate(slot.getUTCDate() - 1);
    }
    return !hasLast || lastMs < slot.getTime();
  }

  if (schedule.mode === "cron") {
    const cron = parseCronExpression(schedule.cron ?? "");
    if (!cron) return false;
    const latest = latestCronTick(cron, now);
    if (!latest) return false;
    return !hasLast || lastMs < latest.getTime();
  }

  return false;
}
