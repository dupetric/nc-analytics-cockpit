/**
 * Unified v2 Time model: calendar & ISO-8601 week hierarchies, relative time
 * presets, structured `timeFilter` matching and period shifting (`shiftTimeMember`).
 *
 * All calendar arithmetic operates in pure UTC on validated ISO day strings
 * (`YYYY-MM-DD`), avoiding DST / local-timezone drift. `today` is always
 * injectable so deterministic fixtures and `SAMPLE_TODAY` work identically to
 * live Europe/Berlin dates.
 *
 * PURE module: no `fs`, no `next/*`, importable from client, server and scripts.
 */

import { dayLabel, monthOf, weekdayOf, weekOf } from "./dataset";
import { TIME_HIERARCHY_DEFS, WEEKDAY_MEMBERS, type CubeHierarchy } from "./schema";

export { TIME_HIERARCHY_DEFS };

const DAY_MS = 86_400_000;
const MONTHS = ["Jan", "Feb", "Mär", "Apr", "Mai", "Jun", "Jul", "Aug", "Sep", "Okt", "Nov", "Dez"] as const;

export const TIME_HIERARCHY_IDS = ["default", "weekly", "weekday", "legacy_week"] as const;
export type TimeHierarchyId = (typeof TIME_HIERARCHY_IDS)[number];

export const TIME_LEVEL_KEYS = [
  "Jahr",
  "Quartal",
  "Monat",
  "Tag",
  "IsoJahr",
  "IsoWoche",
  "Wochentag",
  "Zeit",
] as const;
export type TimeLevelKey = (typeof TIME_LEVEL_KEYS)[number];

const TIME_LEVEL_SET: ReadonlySet<string> = new Set(TIME_LEVEL_KEYS);

export function isTimeLevelKey(k: string): k is TimeLevelKey {
  return TIME_LEVEL_SET.has(k);
}

export const RELATIVE_TIME_IDS = [
  "current_month",
  "prev_month",
  "last_12_months",
  "last_24_months",
  "last_3_years",
  "last_5_years",
  "last_30_days",
  "current_year",
  "prev_year",
  "ytd",
  "prev_year_ytd",
  "current_week",
  "prev_week",
  "last_4_weeks",
] as const;
export type RelativeTimeId = (typeof RELATIVE_TIME_IDS)[number];

export interface RelativeTimePreset {
  id: RelativeTimeId;
  label: string;
  hierarchy: "default" | "weekly";
}

export const RELATIVE_TIME_PRESETS: readonly RelativeTimePreset[] = [
  { id: "current_month", label: "Current month", hierarchy: "default" },
  { id: "prev_month", label: "Previous month", hierarchy: "default" },
  { id: "last_12_months", label: "Last 12 months", hierarchy: "default" },
  { id: "last_24_months", label: "Last 24 months", hierarchy: "default" },
  { id: "last_3_years", label: "Last 3 years", hierarchy: "default" },
  { id: "last_5_years", label: "Last 5 years", hierarchy: "default" },
  { id: "last_30_days", label: "Last 30 days", hierarchy: "default" },
  { id: "current_year", label: "Current year", hierarchy: "default" },
  { id: "prev_year", label: "Previous year", hierarchy: "default" },
  { id: "ytd", label: "Year to date", hierarchy: "default" },
  { id: "prev_year_ytd", label: "Previous year to date", hierarchy: "default" },
  { id: "current_week", label: "Current week", hierarchy: "weekly" },
  { id: "prev_week", label: "Previous week", hierarchy: "weekly" },
  { id: "last_4_weeks", label: "Last 4 weeks", hierarchy: "weekly" },
];

export type TimeBoundUnit = "day" | "week" | "month" | "quarter" | "year";

export type TimeBound =
  | { kind: "exact"; day: string }
  | { kind: "relative"; offset: number; unit: TimeBoundUnit };

export interface TimeFilter {
  from?: TimeBound;
  to?: TimeBound;
}

export interface DayRange {
  from: string;
  to: string;
}

/** Returns the standard Time hierarchy definitions (cloned so callers cannot mutate constants). */
export function timeHierarchyDefs(): CubeHierarchy[] {
  return TIME_HIERARCHY_DEFS.map((h) => ({
    ...h,
    levels: h.levels.map((l) => ({ ...l })),
  }));
}

// ── Pure UTC calendar primitives ─────────────────────────────────────────────

const berlinFmt = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Berlin",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** Current calendar day `"YYYY-MM-DD"` in `Europe/Berlin`. */
export function todayBerlin(now: Date = new Date()): string {
  return berlinFmt.format(now);
}

/** Validates an ISO calendar day `"YYYY-MM-DD"`, rejecting impossible dates like `"2026-02-31"`. */
export function parseIsoDay(day: string): { year: number; month: number; day: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const d = Number(m[3]);
  if (month < 1 || month > 12 || d < 1 || d > 31) return null;
  const check = new Date(Date.UTC(year, month - 1, d));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() + 1 !== month || check.getUTCDate() !== d) {
    return null;
  }
  return { year, month, day: d };
}

/** Formats `(year, month, day)` as `"YYYY-MM-DD"`. */
export function formatIsoDay(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** Number of days in a calendar month (`month` is 1..12). */
export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Shifts an ISO day by `delta` calendar days in UTC. */
export function addDays(day: string, delta: number): string {
  const p = parseIsoDay(day);
  if (!p) return day;
  const dt = new Date(Date.UTC(p.year, p.month - 1, p.day + delta));
  return formatIsoDay(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

/** Shifts an ISO day by `deltaMonths` calendar months, clamping day-of-month to the target month's length. */
export function addMonths(day: string, deltaMonths: number): string {
  const p = parseIsoDay(day);
  if (!p) return day;
  const total = p.year * 12 + (p.month - 1) + deltaMonths;
  const targetYear = Math.floor(total / 12);
  const targetMonth = (((total % 12) + 12) % 12) + 1;
  const clampedDay = Math.min(p.day, daysInMonth(targetYear, targetMonth));
  return formatIsoDay(targetYear, targetMonth, clampedDay);
}

/** Shifts an ISO day by `deltaQuarters` quarters (3 months each), clamping day-of-month. */
export function addQuarters(day: string, deltaQuarters: number): string {
  return addMonths(day, deltaQuarters * 3);
}

/** Shifts an ISO day by `deltaYears` years, clamping Feb 29 to Feb 28 in non-leap years. */
export function addYears(day: string, deltaYears: number): string {
  return addMonths(day, deltaYears * 12);
}

// ── Time level member derivation (ISO day -> level member key) ───────────────

/** Calendar quarter of an ISO day, e.g. `"Q4 2025"`, `"Q1 2026"`. */
export function quarterOf(day: string): string {
  const month = Number(day.slice(5, 7));
  const q = Math.floor((month - 1) / 3) + 1;
  return `Q${q} ${day.slice(0, 4)}`;
}

/** ISO-8601 week year and week number (1..53) of an ISO day. */
export function isoWeekParts(day: string): { isoYear: number; isoWeek: number } {
  const p = parseIsoDay(day);
  if (!p) return { isoYear: 1970, isoWeek: 1 };
  const d = new Date(Date.UTC(p.year, p.month - 1, p.day));
  const dow = (d.getUTCDay() + 6) % 7; // Mon = 0 .. Sun = 6
  const thuMs = Date.UTC(p.year, p.month - 1, p.day - dow + 3);
  const thu = new Date(thuMs);
  const isoYear = thu.getUTCFullYear();
  const jan1Ms = Date.UTC(isoYear, 0, 1);
  const dayOfYearThu = Math.floor((thuMs - jan1Ms) / DAY_MS);
  const isoWeek = Math.floor(dayOfYearThu / 7) + 1;
  return { isoYear, isoWeek };
}

/** ISO week-numbering year of a day, e.g. `"2026"` for `"2025-12-30"`. */
export function isoYearOf(day: string): string {
  return String(isoWeekParts(day).isoYear);
}

/** ISO week key of a day, e.g. `"2026-W01"` for `"2025-12-30"`. */
export function isoWeekOf(day: string): string {
  const { isoYear, isoWeek } = isoWeekParts(day);
  return `${isoYear}-W${String(isoWeek).padStart(2, "0")}`;
}

/** Monday ISO day `"YYYY-MM-DD"` of the given ISO year and week number. */
export function isoWeekMonday(isoYear: number, isoWeek: number): string {
  const jan4 = new Date(Date.UTC(isoYear, 0, 4));
  const dow = (jan4.getUTCDay() + 6) % 7;
  const w1MonMs = Date.UTC(isoYear, 0, 4 - dow);
  const target = new Date(w1MonMs + (isoWeek - 1) * 7 * DAY_MS);
  return formatIsoDay(target.getUTCFullYear(), target.getUTCMonth() + 1, target.getUTCDate());
}

/** Number of ISO weeks in `isoYear` (52 or 53). */
export function isoWeeksInYear(isoYear: number): number {
  return isoWeekParts(formatIsoDay(isoYear, 12, 28)).isoWeek;
}

/** Monday ISO day of the ISO week containing `day`. */
export function mondayOfDay(day: string): string {
  const p = parseIsoDay(day);
  if (!p) return day;
  const d = new Date(Date.UTC(p.year, p.month - 1, p.day));
  const dow = (d.getUTCDay() + 6) % 7;
  return addDays(day, -dow);
}

/** Extracts the member key of a day at any v2 or legacy time level. */
export function timeMemberAt(day: string, level: TimeLevelKey): string {
  switch (level) {
    case "Jahr":
      return day.slice(0, 4);
    case "Quartal":
      return quarterOf(day);
    case "Monat":
      return monthOf(day);
    case "Tag":
      return dayLabel(day);
    case "IsoJahr":
      return isoYearOf(day);
    case "IsoWoche":
      return isoWeekOf(day);
    case "Wochentag":
      return weekdayOf(day);
    case "Zeit":
      return weekOf(day);
  }
}

// ── Parsing time member keys back to ISO dates / ranges ──────────────────────

const MONTH_INDEX: ReadonlyMap<string, number> = new Map(MONTHS.map((name, idx) => [name, idx]));

function parseGermanDayLabel(key: string): string | null {
  if (/^\d{4}-\d{2}-\d{2}$/.test(key)) return parseIsoDay(key) ? key : null;
  const m = /^(\d{1,2})\.\s*([^\s.]+)\.\s*(\d{4})$/.exec(key.trim());
  if (!m) return null;
  const dNum = Number(m[1]);
  const monName = m[2];
  const yNum = Number(m[3]);
  if (monName === undefined) return null;
  const mIdx = MONTH_INDEX.get(monName);
  if (mIdx === undefined) return null;
  const iso = formatIsoDay(yNum, mIdx + 1, dNum);
  return parseIsoDay(iso) ? iso : null;
}

function parseMonthKey(key: string): { year: number; month: number } | null {
  const m = /^([^\s]+)\s+(\d{4})$/.exec(key.trim());
  if (!m) return null;
  const monName = m[1];
  const yStr = m[2];
  if (monName === undefined || yStr === undefined) return null;
  const mIdx = MONTH_INDEX.get(monName);
  if (mIdx === undefined) return null;
  return { year: Number(yStr), month: mIdx + 1 };
}

function parseQuarterKey(key: string): { year: number; quarter: number } | null {
  const m = /^Q([1-4])\s+(\d{4})$/.exec(key.trim());
  if (!m) return null;
  return { quarter: Number(m[1]), year: Number(m[2]) };
}

function parseIsoWeekKey(key: string): { isoYear: number; isoWeek: number } | null {
  const m = /^(\d{4})-W(\d{2})$/.exec(key.trim());
  if (!m) return null;
  const isoYear = Number(m[1]);
  const isoWeek = Number(m[2]);
  if (isoWeek < 1 || isoWeek > isoWeeksInYear(isoYear)) return null;
  return { isoYear, isoWeek };
}

/**
 * Returns the inclusive ISO day range `[from, to]` covered by a time member key,
 * or `null` for cyclic / year-less levels (`Wochentag`, legacy `Zeit`).
 */
export function timeMemberRange(level: string, memberKey: string): DayRange | null {
  switch (level) {
    case "Jahr": {
      if (!/^\d{4}$/.test(memberKey)) return null;
      return { from: `${memberKey}-01-01`, to: `${memberKey}-12-31` };
    }
    case "Quartal": {
      const q = parseQuarterKey(memberKey);
      if (!q) return null;
      const startMonth = (q.quarter - 1) * 3 + 1;
      const endMonth = startMonth + 2;
      return {
        from: formatIsoDay(q.year, startMonth, 1),
        to: formatIsoDay(q.year, endMonth, daysInMonth(q.year, endMonth)),
      };
    }
    case "Monat": {
      const ym = parseMonthKey(memberKey);
      if (!ym) return null;
      return {
        from: formatIsoDay(ym.year, ym.month, 1),
        to: formatIsoDay(ym.year, ym.month, daysInMonth(ym.year, ym.month)),
      };
    }
    case "Tag": {
      const iso = parseGermanDayLabel(memberKey);
      return iso ? { from: iso, to: iso } : null;
    }
    case "IsoJahr": {
      if (!/^\d{4}$/.test(memberKey)) return null;
      const y = Number(memberKey);
      const lastW = isoWeeksInYear(y);
      return {
        from: isoWeekMonday(y, 1),
        to: addDays(isoWeekMonday(y, lastW), 6),
      };
    }
    case "IsoWoche": {
      const iw = parseIsoWeekKey(memberKey);
      if (!iw) return null;
      const mon = isoWeekMonday(iw.isoYear, iw.isoWeek);
      return { from: mon, to: addDays(mon, 6) };
    }
    default:
      return null;
  }
}

// ── Relative time presets & structured `timeFilter` ──────────────────────────

/**
 * Resolves one of the 9 relative time presets inclusively up to the active
 * period of `today` (`[ref - (N - 1) units .. ref]`).
 */
export function resolveRelativeTime(
  id: RelativeTimeId,
  today: string,
): DayRange & { hierarchy: "default" | "weekly" } {
  const p = parseIsoDay(today);
  if (!p) throw new Error(`Invalid reference day: ${today}`);

  switch (id) {
    case "current_month":
      return {
        from: formatIsoDay(p.year, p.month, 1),
        to: formatIsoDay(p.year, p.month, daysInMonth(p.year, p.month)),
        hierarchy: "default",
      };
    case "prev_month": {
      const prevFirst = addMonths(formatIsoDay(p.year, p.month, 1), -1);
      const prevParts = parseIsoDay(prevFirst) ?? p;
      return {
        from: prevFirst,
        to: formatIsoDay(prevParts.year, prevParts.month, daysInMonth(prevParts.year, prevParts.month)),
        hierarchy: "default",
      };
    }
    case "last_12_months": {
      const startFirst = addMonths(formatIsoDay(p.year, p.month, 1), -11);
      return {
        from: startFirst,
        to: formatIsoDay(p.year, p.month, daysInMonth(p.year, p.month)),
        hierarchy: "default",
      };
    }
    case "last_24_months": {
      const startFirst = addMonths(formatIsoDay(p.year, p.month, 1), -23);
      return {
        from: startFirst,
        to: formatIsoDay(p.year, p.month, daysInMonth(p.year, p.month)),
        hierarchy: "default",
      };
    }
    case "last_3_years":
      return {
        from: formatIsoDay(p.year - 2, 1, 1),
        to: formatIsoDay(p.year, 12, 31),
        hierarchy: "default",
      };
    case "last_5_years":
      return {
        from: formatIsoDay(p.year - 4, 1, 1),
        to: formatIsoDay(p.year, 12, 31),
        hierarchy: "default",
      };
    case "last_30_days":
      return {
        from: addDays(today, -29),
        to: today,
        hierarchy: "default",
      };
    case "current_year":
      return {
        from: formatIsoDay(p.year, 1, 1),
        to: formatIsoDay(p.year, 12, 31),
        hierarchy: "default",
      };
    case "prev_year":
      return {
        from: formatIsoDay(p.year - 1, 1, 1),
        to: formatIsoDay(p.year - 1, 12, 31),
        hierarchy: "default",
      };
    case "ytd":
      return {
        from: formatIsoDay(p.year, 1, 1),
        to: today,
        hierarchy: "default",
      };
    case "prev_year_ytd":
      return {
        from: formatIsoDay(p.year - 1, 1, 1),
        to: addYears(today, -1),
        hierarchy: "default",
      };
    case "current_week": {
      const mon = mondayOfDay(today);
      return { from: mon, to: addDays(mon, 6), hierarchy: "weekly" };
    }
    case "prev_week": {
      const mon = addDays(mondayOfDay(today), -7);
      return { from: mon, to: addDays(mon, 6), hierarchy: "weekly" };
    }
    case "last_4_weeks": {
      const curMon = mondayOfDay(today);
      return { from: addDays(curMon, -21), to: addDays(curMon, 6), hierarchy: "weekly" };
    }
  }
}

/**
 * Resolves a structured `TimeBound` relative to `today`.
 * Note: `{ kind: "relative", offset: -30, unit: "day" }` literally shifts `today`
 * by `-30` days (matching eazyBI "between 30 days ago and today").
 */
export function resolveTimeBound(bound: TimeBound, today: string): string | null {
  if (bound.kind === "exact") {
    return parseIsoDay(bound.day) ? bound.day : null;
  }
  if (!parseIsoDay(today)) return null;
  switch (bound.unit) {
    case "day":
      return addDays(today, bound.offset);
    case "week":
      return addDays(today, bound.offset * 7);
    case "month":
      return addMonths(today, bound.offset);
    case "quarter":
      return addQuarters(today, bound.offset);
    case "year":
      return addYears(today, bound.offset);
  }
}

/** Resolves a `TimeFilter` into optional inclusive ISO day bounds `{ from?, to? }`. */
export function resolveTimeFilter(filter: TimeFilter | undefined, today: string): { from?: string; to?: string } {
  if (!filter) return {};
  const from = filter.from ? (resolveTimeBound(filter.from, today) ?? undefined) : undefined;
  const to = filter.to ? (resolveTimeBound(filter.to, today) ?? undefined) : undefined;
  return { ...(from ? { from } : {}), ...(to ? { to } : {}) };
}

/** True when an ISO day `"YYYY-MM-DD"` satisfies the inclusive `TimeFilter`. */
export function matchesTimeFilter(day: string, filter: TimeFilter | undefined, today: string): boolean {
  if (!filter || (!filter.from && !filter.to)) return true;
  const { from, to } = resolveTimeFilter(filter, today);
  if (from && day < from) return false;
  if (to && day > to) return false;
  return true;
}

// ── Period shifting (`prevPeriod`, `shift`, `monthAgo`, `yearAgo`) ───────────

/**
 * Shifts a time member key by `offset` steps at its OWN level
 * (e.g. `shiftTimeMember("Monat", "Jan 2026", -1)` -> `"Dez 2025"`,
 * `shiftTimeMember("IsoWoche", "2027-W01", -1)` -> `"2026-W53"`).
 * Returns `null` when the key cannot be parsed or shifted cleanly.
 */
export function shiftTimeMember(level: string, memberKey: string, offset: number): string | null {
  if (!Number.isInteger(offset)) return null;
  switch (level) {
    case "Jahr":
    case "IsoJahr": {
      if (!/^\d{4}$/.test(memberKey)) return null;
      const y = Number(memberKey) + offset;
      return y >= 1 && y <= 9999 ? String(y).padStart(4, "0") : null;
    }
    case "Quartal": {
      const q = parseQuarterKey(memberKey);
      if (!q) return null;
      const total = q.year * 4 + (q.quarter - 1) + offset;
      const ny = Math.floor(total / 4);
      if (ny < 1 || ny > 9999) return null;
      const nq = (((total % 4) + 4) % 4) + 1;
      return `Q${nq} ${String(ny).padStart(4, "0")}`;
    }
    case "Monat": {
      const ym = parseMonthKey(memberKey);
      if (!ym) return null;
      const total = ym.year * 12 + (ym.month - 1) + offset;
      const ny = Math.floor(total / 12);
      if (ny < 1 || ny > 9999) return null;
      const nm = ((total % 12) + 12) % 12;
      const mName = MONTHS[nm];
      return mName !== undefined ? `${mName} ${String(ny).padStart(4, "0")}` : null;
    }
    case "Tag": {
      const iso = parseGermanDayLabel(memberKey);
      if (!iso) return null;
      return dayLabel(addDays(iso, offset));
    }
    case "IsoWoche": {
      const iw = parseIsoWeekKey(memberKey);
      if (!iw) return null;
      const mon = isoWeekMonday(iw.isoYear, iw.isoWeek);
      return isoWeekOf(addDays(mon, offset * 7));
    }
    case "Wochentag": {
      const idx = WEEKDAY_MEMBERS.indexOf(memberKey);
      if (idx < 0) return null;
      const next = WEEKDAY_MEMBERS[(((idx + offset) % 7) + 7) % 7];
      return next ?? null;
    }
    case "Zeit": {
      const m = /^KW\s+(\d{1,2})$/.exec(memberKey.trim());
      if (!m) return null;
      const w = Number(m[1]) + offset;
      return w >= 1 && w <= 53 ? `KW ${w}` : null;
    }
    default:
      return null;
  }
}

export type ShiftUnitLevel = "Jahr" | "Quartal" | "Monat" | "IsoJahr" | "IsoWoche" | "Tag";

/**
 * Shifts a time member at `level` by `offset` units of a coarser or equal `unit`
 * (e.g. `shiftTimeMemberByUnit("Monat", "Feb 2026", "Jahr", -1)` -> `"Feb 2025"`,
 * `shiftTimeMemberByUnit("Tag", "31. Mär. 2026", "Monat", -1)` -> `"28. Feb. 2026"`).
 * Returns `null` when the shift is not meaningful (e.g. shifting a year by months).
 */
export function shiftTimeMemberByUnit(
  level: string,
  memberKey: string,
  unit: ShiftUnitLevel,
  offset: number,
): string | null {
  if (!Number.isInteger(offset)) return null;
  if (unit === level) return shiftTimeMember(level, memberKey, offset);

  if (level === "Monat") {
    if (unit === "Quartal") return shiftTimeMember("Monat", memberKey, offset * 3);
    if (unit === "Jahr") return shiftTimeMember("Monat", memberKey, offset * 12);
    return null;
  }
  if (level === "Quartal") {
    if (unit === "Jahr") return shiftTimeMember("Quartal", memberKey, offset * 4);
    return null;
  }
  if (level === "Tag") {
    const iso = parseGermanDayLabel(memberKey);
    if (!iso) return null;
    if (unit === "IsoWoche") return dayLabel(addDays(iso, offset * 7));
    if (unit === "Monat") return dayLabel(addMonths(iso, offset));
    if (unit === "Quartal") return dayLabel(addQuarters(iso, offset));
    if (unit === "Jahr" || unit === "IsoJahr") return dayLabel(addYears(iso, offset));
    return null;
  }
  if (level === "IsoWoche" && (unit === "Jahr" || unit === "IsoJahr")) {
    const iw = parseIsoWeekKey(memberKey);
    if (!iw) return null;
    const ny = iw.isoYear + offset;
    if (ny < 1 || ny > 9999 || iw.isoWeek > isoWeeksInYear(ny)) return null;
    return `${String(ny).padStart(4, "0")}-W${String(iw.isoWeek).padStart(2, "0")}`;
  }
  return null;
}

/**
 * Returns the parent Time level within `hierarchy` (or `null` when top-level -> `ALL`).
 * Used by ClickHouse OLAP Phase 2 `parent(expr, Time)` rollups.
 */
export function parentTimeLevel(level: TimeLevelKey, hierarchy: string): TimeLevelKey | null {
  if (hierarchy === "weekly") {
    if (level === "Tag") return "IsoWoche";
    if (level === "IsoWoche") return "IsoJahr";
    return null;
  }
  if (hierarchy === "weekday" || hierarchy === "legacy_week") {
    return null;
  }
  // Default calendar hierarchy: Jahr -> Quartal -> Monat -> Tag
  if (level === "Tag") return "Monat";
  if (level === "Monat") return "Quartal";
  if (level === "Quartal") return "Jahr";
  return null;
}

/**
 * Computes the parent member key for a Time member within `hierarchy` (or `null` when parent is `ALL`).
 * Examples:
 *   - `parentTimeMemberKey("Monat", "default", "Feb 2026")` -> `{ level: "Quartal", key: "Q1 2026" }`
 *   - `parentTimeMemberKey("Tag", "weekly", "30. Dez. 2025")` -> `{ level: "IsoWoche", key: "2026-W01" }`
 */
export function parentTimeMemberKey(
  level: TimeLevelKey,
  hierarchy: string,
  memberKey: string,
): { level: TimeLevelKey; key: string } | null {
  const pLevel = parentTimeLevel(level, hierarchy);
  if (!pLevel) return null;

  if (level === "Monat" && pLevel === "Quartal") {
    const ym = parseMonthKey(memberKey);
    if (!ym) return null;
    const q = Math.floor((ym.month - 1) / 3) + 1;
    return { level: "Quartal", key: `Q${q} ${String(ym.year).padStart(4, "0")}` };
  }
  if (level === "Quartal" && pLevel === "Jahr") {
    const q = parseQuarterKey(memberKey);
    if (!q) return null;
    return { level: "Jahr", key: String(q.year).padStart(4, "0") };
  }
  if (level === "Tag") {
    const iso = parseGermanDayLabel(memberKey);
    if (!iso) return null;
    if (pLevel === "Monat") return { level: "Monat", key: monthOf(iso) };
    if (pLevel === "IsoWoche") return { level: "IsoWoche", key: isoWeekOf(iso) };
  }
  if (level === "IsoWoche" && pLevel === "IsoJahr") {
    const iw = parseIsoWeekKey(memberKey);
    if (!iw) return null;
    return { level: "IsoJahr", key: String(iw.isoYear).padStart(4, "0") };
  }
  return null;
}

/**
 * Expands inclusive ISO date bounds `{ from?, to? }` to cover all time shifts
 * required by `shift(...)`, `prevPeriod(...)`, `monthAgo*`, and `yearAgo*`.
 * Adds a small calendar safety padding (1 week for ISO weeks / leap years) so
 * ClickHouse Silver `Date32` partition pruning stays fast and 100% lossless over
 * multi-year ranges (1–10+ years).
 */
export function expandDateBoundsForShifts(
  bounds: { from?: string; to?: string },
  shifts: readonly { unit?: ShiftUnitLevel; offset: number }[],
  axisLevel?: TimeLevelKey,
): { from?: string; to?: string } {
  if ((!bounds.from && !bounds.to) || shifts.length === 0) return bounds;

  const shiftIsoDay = (day: string, unit: ShiftUnitLevel | TimeLevelKey | undefined, offset: number): string => {
    switch (unit) {
      case "Jahr":
      case "IsoJahr":
        return addYears(day, offset);
      case "Quartal":
        return addQuarters(day, offset);
      case "Monat":
        return addMonths(day, offset);
      case "IsoWoche":
      case "Zeit":
        return addDays(day, offset * 7);
      case "Tag":
        return addDays(day, offset);
      default:
        return addDays(day, offset * 7);
    }
  };

  let minFrom = bounds.from;
  let maxTo = bounds.to;

  for (const s of shifts) {
    const effectiveUnit = s.unit ?? axisLevel;
    if (bounds.from) {
      // Shift start backward (with 7-day buffer for ISO-week / month-end boundary alignment)
      const shiftedFrom = addDays(shiftIsoDay(bounds.from, effectiveUnit, s.offset), -7);
      if (!minFrom || shiftedFrom < minFrom) minFrom = shiftedFrom;
    }
    if (bounds.to) {
      const shiftedTo = addDays(shiftIsoDay(bounds.to, effectiveUnit, s.offset), 7);
      if (!maxTo || shiftedTo > maxTo) maxTo = shiftedTo;
    }
  }

  return {
    ...(minFrom ? { from: minFrom } : {}),
    ...(maxTo ? { to: maxTo } : {}),
  };
}
