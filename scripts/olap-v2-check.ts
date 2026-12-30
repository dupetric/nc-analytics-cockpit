/**
 * OLAP v2 check suite: `npm run olap2:check`
 *
 * Covers the deterministic 8-row fixture (reference date `2026-02-15`, Sunday KW 7),
 * all 20 checks from `docs/cube-engine-konzept.md` (Section 6), plus 15b-1
 * foundation checks (CubeIndex parity on `sampleRows()`, v1->v2 upgrade examples,
 * idempotence, and all `CUBE_LIMITS.v2` German error messages).
 *
 * Checks that depend on the v2 execution pipeline / expression engine / N-level
 * table (rounds 15b-2 and 15b-3) are registered with their full query specs and
 * hand-calculated expected values via `todo(name, stage, spec)`.
 *
 * Exits with code 0 when all active checks pass, or code 1 on any active failure.
 */

import { resultCsv } from "../src/components/report/builder/csv";
import { buildLogicalDimensionMembers, cubeMetadata, logicalDimensionsInfo } from "../src/lib/cube/api";
import { BUILTIN_DEFINITIONS } from "../src/lib/cube/builtin";
import { getCube } from "../src/lib/cube/cubes";
import { sampleRows } from "../src/lib/cube/dataset";
import {
  cubeDefinitionSchema,
  cubeFromDefinition,
  definitionError,
  factsFromRows,
  type CubeDefinition,
  type SourceRow,
} from "../src/lib/cube/definition";
import { drillThroughRows } from "../src/lib/cube/drillthrough";
import { cascadingPageMembers, executeQuery } from "../src/lib/cube/engine";
import { executeMdx } from "../src/lib/cube/eval";
import {
  aggregateMeasure,
  buildCubeIndex,
  filterFactsByTimeRange,
  hierarchyTree,
  intersectSorted,
  postingsOf,
  type CubeIndex,
} from "../src/lib/cube/fact-index";
import { sampleFacts } from "../src/lib/cube/facts";
import { queryCubeErrors } from "../src/lib/cube/guard";
import {
  collapseAll,
  drillAcross,
  drillDown,
  drillIntoLevel,
  drillLevelsV2,
  drillUp,
  expandAll,
  toggleExpand,
} from "../src/lib/cube/hierarchy";
import { MdxQueryError, parseMdx } from "../src/lib/cube/mdx";
import {
  CUBE_LIMITS,
  FORMAT_TONES,
  calcKey,
  cubeQueryError,
  cubeQuerySchema,
  cubeQueryV2Schema,
  fromMdx,
  isSafeRegexPattern,
  parseQuerySpec,
  querySpec,
  type CubeQuery,
  type CubeQueryV2,
} from "../src/lib/cube/query";
import {
  ALL_MEMBER_KEY,
  MEASURES_DIM,
  NONE_MEMBER_KEY,
  NONE_MEMBER_LABEL,
  TIME_DIM_KEY,
  cubeLogicalDimensions,
  type CubeDef,
} from "../src/lib/cube/schema";
import { cubeTable, formatCellValue, type CubeTableLayout } from "../src/lib/cube/table";
import {
  RELATIVE_TIME_IDS,
  isoWeekOf,
  isoYearOf,
  matchesTimeFilter,
  quarterOf,
  resolveRelativeTime,
  resolveTimeFilter,
  shiftTimeMember,
  shiftTimeMemberByUnit,
  type RelativeTimeId,
  type TimeFilter,
} from "../src/lib/cube/time";
import { upgradeQuery } from "../src/lib/cube/upgrade";
import { buildSystemPrompt } from "../src/lib/report/ai/prompt";

// ── Test runner helpers ──────────────────────────────────────────────────────

let activeCount = 0;
const openCount = 0;
let failedCount = 0;

function stableStringify(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) {
    return `[${v.map((item) => (item === undefined ? "null" : stableStringify(item))).join(",")}]`;
  }
  const entries: [string, unknown][] = Object.entries(v)
    .filter(([, val]) => val !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, val]) => `${JSON.stringify(k)}:${stableStringify(val)}`).join(",")}}`;
}

function formatVal(v: unknown): string {
  return typeof v === "string" ? v : stableStringify(v);
}

function ok(name: string, cond: boolean, expected?: unknown, actual?: unknown): void {
  activeCount++;
  if (cond) {
    console.log(`ok     – ${name}`);
  } else {
    failedCount++;
    const detail =
      expected !== undefined || actual !== undefined
        ? `\n         Soll: ${formatVal(expected)}\n         Ist:  ${formatVal(actual)}`
        : "";
    console.error(`FAIL   – ${name}${detail}`);
  }
}

function eq(name: string, actual: unknown, expected: unknown): void {
  ok(name, stableStringify(actual) === stableStringify(expected), expected, actual);
}

type PlacedCell<T> = { cell: T; r: number; c: number };

function placeGrid<T extends { colSpan: number; rowSpan: number }>(
  rows: T[][],
  width: number,
): { placed: PlacedCell<T>[]; error?: string } {
  const taken = rows.map(() => Array.from({ length: width }, () => false));
  const placed: PlacedCell<T>[] = [];
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r] ?? [];
    let c = 0;
    for (const cell of row) {
      while (c < width && taken[r]?.[c]) c++;
      for (let dr = 0; dr < cell.rowSpan; dr++) {
        for (let dc = 0; dc < cell.colSpan; dc++) {
          if (r + dr >= rows.length || c + dc >= width) {
            return { placed, error: `Zelle ragt aus dem Raster (Zeile ${r}, Spalte ${c})` };
          }
          if (taken[r + dr]?.[c + dc]) {
            return { placed, error: `Zellen ueberlappen (Zeile ${r + dr}, Spalte ${c + dc})` };
          }
          const tRow = taken[r + dr];
          if (tRow) tRow[c + dc] = true;
        }
      }
      placed.push({ cell, r, c });
      c += cell.colSpan;
    }
  }
  const hole = taken.findIndex((row) => row.includes(false));
  return hole >= 0 ? { placed, error: `Luecke in Zeile ${hole}, Spalte ${taken[hole]?.indexOf(false) ?? -1}` } : { placed };
}

function gridError(t: CubeTableLayout): string | null {
  const width = t.rowHeads + t.leaves.length;
  if (t.rowHeadLabels.length !== t.rowHeads) return "rowHeadLabels passt nicht zu rowHeads";
  const head = placeGrid(t.head, width);
  if (head.error) return `Kopf: ${head.error}`;
  const body = placeGrid(
    t.body.map((row) => [
      ...row.heads.filter((h) => h.span > 0).map((h) => ({ colSpan: 1, rowSpan: h.span })),
      ...row.cells.map(() => ({ colSpan: 1, rowSpan: 1 })),
    ]),
    width,
  );
  if (body.error) return `Zeilen: ${body.error}`;
  if (t.body.some((row) => row.cells.length !== t.leaves.length || row.heads.length !== t.rowHeads)) {
    return "Zeile mit falscher Zellenzahl";
  }
  if (t.foot && t.foot.cells.length !== t.leaves.length) return "Summenzeile mit falscher Zellenzahl";
  return null;
}

function above(t: CubeTableLayout): string[][] {
  const width = t.rowHeads + t.leaves.length;
  const { placed } = placeGrid(t.head, width);
  return t.leaves.map((_, i) => {
    const col = t.rowHeads + i;
    return placed
      .filter((p) => p.c <= col && col < p.c + p.cell.colSpan)
      .sort((a, b) => a.r - b.r)
      .map((p) => p.cell.text);
  });
}

const r1 = (v: number): number => Math.round(v * 10) / 10;

// ── Deterministic 8-row fixture (reference date: 2026-02-15, Sunday KW 7) ────

const FIXTURE_TODAY = "2026-02-15";

const FIXTURE_ROWS: SourceRow[] = [
  { team: "tech", queue: "VPS", prio: "Kritisch", assignee: "User A", eingang_am: "2025-12-30", geschlossen_am: "2025-12-31", loesung_h: 10 },
  { team: "tech", queue: "VPS", prio: "Hoch", assignee: "User A", eingang_am: "2026-01-05", geschlossen_am: "2026-01-06", loesung_h: 20 },
  { team: "tech", queue: "Web", prio: "Kritisch", assignee: "User B", eingang_am: "2026-01-12", geschlossen_am: "2026-01-14", loesung_h: 30 },
  { team: "tech", queue: "Web", prio: "Normal", assignee: "", eingang_am: "2026-01-20", geschlossen_am: "", loesung_h: "" },
  { team: "basic", queue: "Billing", prio: "Hoch", assignee: "User C", eingang_am: "2026-01-25", geschlossen_am: "2026-01-26", loesung_h: 40 },
  { team: "basic", queue: "Billing", prio: "Normal", assignee: "User C", eingang_am: "2026-02-02", geschlossen_am: "2026-02-03", loesung_h: 12 },
  { team: "basic", queue: "Account", prio: "Kritisch", assignee: "User D", eingang_am: "2026-02-05", geschlossen_am: "2026-02-05", loesung_h: 8 },
  { team: "tech", queue: "VPS", prio: "Normal", assignee: "", eingang_am: "2026-02-10", geschlossen_am: "", loesung_h: "" },
];

const FIXTURE_DEF: CubeDefinition = cubeDefinitionSchema.parse({
  id: "fixture_v2",
  label: "Fixture v2",
  description: "Deterministische 8-Zeilen-Fixture fuer OLAP v2.",
  source: "fixture",
  columns: [
    { column: "team", role: "team" },
    { column: "queue", role: "dimension", key: "Queue", label: "Queue" },
    { column: "prio", role: "dimension", key: "Prioritaet", label: "Priorität", members: ["Kritisch", "Hoch", "Normal"] },
    { column: "assignee", role: "dimension", key: "assignee", label: "Bearbeiter", personal: true },
    { column: "eingang_am", role: "date", key: "eingang", label: "Eingang" },
    { column: "geschlossen_am", role: "date", key: "geschlossen", label: "Geschlossen" },
    { column: "loesung_h", role: "measure", key: "loesung_avg", label: "Ø Lösungszeit", aggregate: "avg", decimals: 1, unit: "h", bookedBy: "geschlossen_am" },
    { column: "assignee", role: "measure", key: "bearbeiter_distinct", label: "Aktive Bearbeiter", aggregate: "distinctCount", decimals: 0, bookedBy: "eingang_am" },
  ],
  calculated: [
    { key: "schliessquote", label: "Schließquote", formula: "geschlossen / eingang * 100", decimals: 1, unit: "%" },
  ],
});

const FIXTURE_CUBE: CubeDef = cubeFromDefinition(FIXTURE_DEF, { id: "fixture", label: "Fixture" }, { groupsAreHeadings: true });
const FIXTURE_INDEX: CubeIndex = buildCubeIndex(FIXTURE_DEF, FIXTURE_ROWS, undefined, FIXTURE_CUBE);

function sumByLevel(index: CubeIndex, levelKey: string, measureKey: string): Record<string, number> {
  const col = index.levels.get(levelKey);
  if (!col) return {};
  const out: Record<string, number> = {};
  for (let id = 0; id < col.keys.length; id++) {
    const memberKey = col.keys[id];
    if (memberKey === undefined) continue;
    const agg = aggregateMeasure(index, measureKey, postingsOf(col, id));
    if (agg.value !== null) out[memberKey] = agg.value;
  }
  return out;
}

// ── 1. Time & hierarchy model (15b.2 + 15b.3) ────────────────────────────────

console.log("1. Zeit- und Hierarchiemodell & CubeIndex (Fixture)");

eq("fixture.definition_valid", definitionError(FIXTURE_DEF, Object.keys(FIXTURE_ROWS[0] ?? {})), null);

// v2.hier.default_vs_weekly
{
  const defaultTree = hierarchyTree(FIXTURE_INDEX, TIME_DIM_KEY, "default");
  const weeklyTree = hierarchyTree(FIXTURE_INDEX, TIME_DIM_KEY, "weekly");
  const weekdayTree = hierarchyTree(FIXTURE_INDEX, TIME_DIM_KEY, "weekday");
  const legacyTree = hierarchyTree(FIXTURE_INDEX, TIME_DIM_KEY, "legacy_week");

  ok(
    "v2.hier.default_vs_weekly: 2025-12-30 Calendar vs ISO week",
    quarterOf("2025-12-30") === "Q4 2025" && isoYearOf("2025-12-30") === "2026" && isoWeekOf("2025-12-30") === "2026-W01",
    "Q4 2025 / ISO 2026 / 2026-W01",
    `${quarterOf("2025-12-30")} / ISO ${isoYearOf("2025-12-30")} / ${isoWeekOf("2025-12-30")}`,
  );

  eq(
    "v2.hier.default_vs_weekly: Default Jahre / Quartale / Monate & Total",
    {
      years: sumByLevel(FIXTURE_INDEX, "Jahr", "eingang"),
      quarters: sumByLevel(FIXTURE_INDEX, "Quartal", "eingang"),
      months: sumByLevel(FIXTURE_INDEX, "Monat", "eingang"),
      total: aggregateMeasure(FIXTURE_INDEX, "eingang").value,
    },
    {
      years: { "2025": 1, "2026": 7 },
      quarters: { "Q4 2025": 1, "Q1 2026": 7 },
      months: { "Dez 2025": 1, "Jan 2026": 4, "Feb 2026": 3 },
      total: 8,
    },
  );

  eq(
    "v2.hier.default_vs_weekly: Weekly ISO-Jahre & ISO-Wochen (kein Straddling)",
    {
      isoYears: sumByLevel(FIXTURE_INDEX, "IsoJahr", "eingang"),
      isoWeeks: sumByLevel(FIXTURE_INDEX, "IsoWoche", "eingang"),
      total: aggregateMeasure(FIXTURE_INDEX, "eingang").value,
      dec30InDefault2025: defaultTree?.byPath.has("Jahr:2025/Quartal:Q4 2025/Monat:Dez 2025/Tag:30. Dez. 2025") ?? false,
      dec30InWeekly2026W01: weeklyTree?.byPath.has("IsoJahr:2026/IsoWoche:2026-W01/Tag:30. Dez. 2025") ?? false,
      hasWeekdayAndLegacy: Boolean(weekdayTree && legacyTree),
    },
    {
      isoYears: { "2026": 8 },
      isoWeeks: {
        "2026-W01": 1,
        "2026-W02": 1,
        "2026-W03": 1,
        "2026-W04": 2,
        "2026-W06": 2,
        "2026-W07": 1,
      },
      total: 8,
      dec30InDefault2025: true,
      dec30InWeekly2026W01: true,
      hasWeekdayAndLegacy: true,
    },
  );
}

// v2.hier.none_branch
{
  const assigneeCol = FIXTURE_INDEX.levels.get("assignee");
  const noneLabel = assigneeCol && assigneeCol.noneId >= 0 ? assigneeCol.labels[assigneeCol.noneId] : undefined;
  eq(
    "v2.hier.none_branch",
    {
      byAssignee: sumByLevel(FIXTURE_INDEX, "assignee", "eingang"),
      noneLabel,
      total: aggregateMeasure(FIXTURE_INDEX, "eingang").value,
    },
    {
      byAssignee: {
        "User A": 2,
        "User B": 1,
        "User C": 2,
        "User D": 1,
        [NONE_MEMBER_KEY]: 2,
      },
      noneLabel: NONE_MEMBER_LABEL,
      total: 8,
    },
  );
}

// v2.time.relative_presets
{
  const presetCounts: Record<string, number | null> = {};
  for (const id of RELATIVE_TIME_IDS) {
    const range = resolveRelativeTime(id, FIXTURE_TODAY);
    const ids = filterFactsByTimeRange(FIXTURE_INDEX, range.from, range.to);
    presetCounts[id] = aggregateMeasure(FIXTURE_INDEX, "eingang", ids).value;
  }
  const expectedPresets: Record<RelativeTimeId, number | null> = {
    current_month: 3,
    prev_month: 4,
    last_30_days: 5,
    last_12_months: 8,
    last_24_months: 8,
    last_3_years: 8,
    last_5_years: 8,
    current_year: 7,
    prev_year: 1,
    ytd: 7,
    prev_year_ytd: null,
    current_week: 1,
    prev_week: 2,
    last_4_weeks: 5,
  };
  eq("v2.time.relative_presets", presetCounts, expectedPresets);

  // Also check shiftTimeMember & shiftTimeMemberByUnit across year / ISO-53 boundaries
  eq(
    "v2.time.shift_members",
    {
      prevMonth: shiftTimeMember("Monat", "Jan 2026", -1),
      nextMonth: shiftTimeMember("Monat", "Dez 2025", 1),
      prevQuarter: shiftTimeMember("Quartal", "Q1 2026", -1),
      prevDay: shiftTimeMember("Tag", "1. Jan. 2026", -1),
      prevIsoWeek2026: shiftTimeMember("IsoWoche", "2026-W01", -1),
      prevIsoWeek2027: shiftTimeMember("IsoWoche", "2027-W01", -1),
      prevWeekday: shiftTimeMember("Wochentag", "Mo", -1),
      monthYearAgo: shiftTimeMemberByUnit("Monat", "Feb 2026", "Jahr", -1),
      dayMonthAgo: shiftTimeMemberByUnit("Tag", "31. Mär. 2026", "Monat", -1),
    },
    {
      prevMonth: "Dez 2025",
      nextMonth: "Jan 2026",
      prevQuarter: "Q4 2025",
      prevDay: "31. Dez. 2025",
      prevIsoWeek2026: "2025-W52",
      prevIsoWeek2027: "2026-W53",
      prevWeekday: "So",
      monthYearAgo: "Feb 2025",
      dayMonthAgo: "28. Feb. 2026",
    },
  );
}

// v2.time.filter_between
{
  const relFilter: TimeFilter = {
    from: { kind: "relative", offset: -30, unit: "day" },
    to: { kind: "relative", offset: 0, unit: "day" },
  };
  const relRange = resolveTimeFilter(relFilter, FIXTURE_TODAY);
  const relIds = filterFactsByTimeRange(FIXTURE_INDEX, relRange.from, relRange.to);

  const exactFilter: TimeFilter = {
    from: { kind: "exact", day: "2026-01-01" },
    to: { kind: "exact", day: "2026-01-31" },
  };
  const exactRange = resolveTimeFilter(exactFilter, FIXTURE_TODAY);
  const exactIds = filterFactsByTimeRange(FIXTURE_INDEX, exactRange.from, exactRange.to);
  const exactEingang = aggregateMeasure(FIXTURE_INDEX, "eingang", exactIds).value;
  const exactGeschlossen = aggregateMeasure(FIXTURE_INDEX, "geschlossen", exactIds).value;
  const exactAvg = aggregateMeasure(FIXTURE_INDEX, "loesung_avg", exactIds).value;
  const exactRate =
    exactEingang !== null && exactEingang > 0 && exactGeschlossen !== null
      ? r1((exactGeschlossen / exactEingang) * 100)
      : null;

  eq(
    "v2.time.filter_between",
    {
      relTotal: aggregateMeasure(FIXTURE_INDEX, "eingang", relIds).value,
      exactTotal: exactEingang,
      exactAvg: exactAvg !== null ? r1(exactAvg) : null,
      exactRate,
      boundaryCheck:
        matchesTimeFilter("2026-01-01", exactFilter, FIXTURE_TODAY) &&
        matchesTimeFilter("2026-01-31", exactFilter, FIXTURE_TODAY) &&
        !matchesTimeFilter("2025-12-31", exactFilter, FIXTURE_TODAY) &&
        !matchesTimeFilter("2026-02-01", exactFilter, FIXTURE_TODAY),
    },
    {
      relTotal: 5,
      exactTotal: 4,
      exactAvg: 30,
      exactRate: 75,
      boundaryCheck: true,
    },
  );
}

// v2.agg.distinct_count
{
  eq(
    "v2.agg.distinct_count",
    {
      byTeam: sumByLevel(FIXTURE_INDEX, "Team", "bearbeiter_distinct"),
      total: aggregateMeasure(FIXTURE_INDEX, "bearbeiter_distinct").value,
    },
    {
      byTeam: { tech: 2, basic: 2 },
      total: 4,
    },
  );
}

// ── 2. CubeIndex parity against CubeFact[] on sampleRows() (15b.3) ───────────

console.log("\n2. CubeIndex-Paritaet auf sampleRows() & Team-Scope");
{
  const rows = sampleRows();
  let parityMismatches = 0;
  let firstMismatch = "";

  for (const def of BUILTIN_DEFINITIONS) {
    const cube = getCube(def.id)!;
    const baseMeasures = cube.measures.filter((m) => !m.calculated && !m.hidden && m.aggregate !== "distinctCount");

    for (const scope of [undefined, ["technical"] as const, ["basic"] as const]) {
      const scopeTag = scope ? scope.join(",") : "all";
      const facts = factsFromRows(def, rows, scope);
      const index = buildCubeIndex(def, rows, scope, cube);

      // Compute expected totals and per-dimension-member aggregates from legacy CubeFact[]
      type LegacyAgg = { sum: number; count: number; min: number; max: number };
      const addLegacy = (map: Map<string, LegacyAgg>, k: string, v: number) => {
        const cur = map.get(k);
        if (cur) {
          cur.sum += v;
          cur.count += 1;
          if (v < cur.min) cur.min = v;
          if (v > cur.max) cur.max = v;
        } else {
          map.set(k, { sum: v, count: 1, min: v, max: v });
        }
      };

      const totalAgg = new Map<string, LegacyAgg>();
      const dimAgg = new Map<string, LegacyAgg>();
      for (const f of facts) {
        addLegacy(totalAgg, f.measure, f.value);
        for (const d of cube.dimensions) {
          const mv = f.dims[d.key];
          if (mv !== undefined) addLegacy(dimAgg, `${f.measure}\u0001${d.key}\u0001${mv}`, f.value);
        }
      }

      const readLegacy = (a: LegacyAgg | undefined, agg: string | undefined): number | null => {
        if (!a) return null;
        if (agg === "avg") return a.sum / a.count;
        if (agg === "min") return a.min;
        if (agg === "max") return a.max;
        return a.sum;
      };

      for (const m of baseMeasures) {
        const expTotal = readLegacy(totalAgg.get(m.key), m.aggregate);
        const gotTotal = aggregateMeasure(index, m.key).value;
        const diff = expTotal === null || gotTotal === null ? expTotal !== gotTotal : Math.abs(expTotal - gotTotal) > 1e-9;
        if (diff) {
          parityMismatches++;
          if (!firstMismatch) firstMismatch = `${def.id}[${scopeTag}] total ${m.key}: exp=${expTotal} got=${gotTotal}`;
        }

        for (const d of cube.dimensions) {
          const col = index.levels.get(d.key);
          if (!col) {
            parityMismatches++;
            if (!firstMismatch) firstMismatch = `${def.id}[${scopeTag}] missing level column ${d.key}`;
            continue;
          }
          for (let id = 0; id < col.keys.length; id++) {
            const memberKey = col.keys[id];
            if (memberKey === undefined || memberKey === NONE_MEMBER_KEY) continue;
            const exp = readLegacy(dimAgg.get(`${m.key}\u0001${d.key}\u0001${memberKey}`), m.aggregate);
            const got = aggregateMeasure(index, m.key, postingsOf(col, id)).value;
            const dDiff = exp === null || got === null ? exp !== got : Math.abs(exp - got) > 1e-9;
            if (dDiff) {
              parityMismatches++;
              if (!firstMismatch) {
                firstMismatch = `${def.id}[${scopeTag}] ${m.key} @ ${d.key}=${memberKey}: exp=${exp} got=${got}`;
              }
            }
          }
        }
      }
    }
  }

  ok("v2.index.parity_sample_rows", parityMismatches === 0, "0 Abweichungen", firstMismatch || `${parityMismatches} Abweichungen`);

  // Multi-dimension inverted-index intersection & team-scope isolation
  const eingangDef = BUILTIN_DEFINITIONS.find((d) => d.id === "eingang")!;
  const eingangCube = getCube("eingang")!;
  const techIndex = buildCubeIndex(eingangDef, rows, ["technical"], eingangCube);
  const basicIndex = buildCubeIndex(eingangDef, rows, ["basic"], eingangCube);
  const techTeamCol = techIndex.levels.get("Team");
  const basicTeamCol = basicIndex.levels.get("Team");
  ok(
    "v2.index.team_scope_isolation",
    techTeamCol !== undefined &&
      basicTeamCol !== undefined &&
      JSON.stringify(techTeamCol.keys) === JSON.stringify(["technical"]) &&
      JSON.stringify(basicTeamCol.keys) === JSON.stringify(["basic"]),
    'tech=["technical"], basic=["basic"]',
    `tech=${JSON.stringify(techTeamCol?.keys)}, basic=${JSON.stringify(basicTeamCol?.keys)}`,
  );

  const qCol = techIndex.levels.get("Queue")!;
  const pCol = techIndex.levels.get("Prioritaet")!;
  const rootId = qCol.keyToId.get("Rootserver")!;
  const hochId = pCol.keyToId.get("Hoch")!;
  const sliceIds = intersectSorted(postingsOf(qCol, rootId), postingsOf(pCol, hochId));
  const sliceCount = aggregateMeasure(techIndex, "eingang", sliceIds).value;
  const legacySlice = factsFromRows(eingangDef, rows, ["technical"]).filter(
    (f) => f.measure === "eingang" && f.dims.Queue === "Rootserver" && f.dims.Prioritaet === "Hoch",
  ).length;
  eq("v2.index.inverted_intersection", sliceCount, legacySlice);

  // Empty rows edge case
  const emptyIndex = buildCubeIndex(eingangDef, [], undefined, eingangCube);
  eq("v2.index.empty_rows", { factCount: emptyIndex.factCount, eingang: aggregateMeasure(emptyIndex, "eingang").value }, { factCount: 0, eingang: null });
}

// ── 3. Query model v2, upgradeQuery & limits (15b.4) ─────────────────────────

console.log("\n3. Abfragemodell v2, upgradeQuery & Limits");
{
  const eingangCube = getCube("eingang")!;

  // Byte-for-byte unchanged v1 querySpec
  const v1Sample: CubeQuery = cubeQuerySchema.parse({
    measures: ["offene"],
    rows: ["Queue"],
    columns: ["Alter"],
    filters: [{ dim: "Prioritaet", members: ["Kritisch", "Hoch"] }],
    sort: { by: "offene", dir: "desc" },
    limit: 10,
  });
  const expectedV1Spec =
    '{"measures":["offene"],"rows":["Queue"],"columns":["Alter"],"filters":[{"dim":"Prioritaet","members":["Kritisch","Hoch"]}],"sort":{"by":"offene","dir":"desc"},"limit":10}';
  eq("v2.upgrade.v1_spec_unchanged", querySpec(v1Sample), expectedV1Spec);

  // Concept Example 1: time series (eingang, rows: ["Zeit"])
  const ex1V1 = cubeQuerySchema.parse({ measures: ["eingang", "geschlossen"], rows: ["Zeit"] });
  const ex1Expected: CubeQueryV2 = {
    v: 2,
    compat: "v1",
    measures: ["eingang", "geschlossen"],
    rows: [{ dim: TIME_DIM_KEY, fixedLevel: "Zeit" }],
    columns: [{ dim: MEASURES_DIM }],
    dimensions: { Time: { hierarchy: "legacy_week", mode: "level", level: "Zeit" } },
  };
  const ex1Upgraded = upgradeQuery(eingangCube, ex1V1);
  eq("v2.upgrade.example_1", ex1Upgraded, ex1Expected);
  ok("v2.upgrade.example_1_valid_v2", cubeQueryV2Schema.safeParse(ex1Upgraded).success, true, cubeQueryV2Schema.safeParse(ex1Upgraded));

  // Concept Example 2: cross table with page filter, calc, top N, totalColumn
  const ex2V1 = cubeQuerySchema.parse({
    measures: ["eingang"],
    rows: ["Queue"],
    columns: ["Prioritaet"],
    pages: ["Team"],
    filters: [{ dim: "Team", members: ["technical"] }],
    calcs: [{ of: "eingang", fn: "pctOfTotal" }],
    top: { measure: "eingang", member: "Hoch", n: 2, dir: "top" },
    totalColumn: true,
  });
  const ex2Expected: CubeQueryV2 = {
    v: 2,
    compat: "v1",
    measures: ["eingang"],
    rows: [{ dim: "Queue" }],
    columns: [{ dim: "Prioritaet" }, { dim: MEASURES_DIM }],
    pages: ["Team"],
    dimensions: {
      Queue: { mode: "level", level: "Queue" },
      Prioritaet: { mode: "level", level: "Prioritaet" },
      Team: { mode: "all", page: { members: [{ t: "m", k: "technical" }] } },
    },
    calcs: [{ of: "eingang", fn: "pctOfTotal", scope: "visible" }],
    top: { measure: "eingang", colCoord: ["Hoch"], n: 2, dir: "top" },
    totals: { rows: true, columns: true },
  };
  const ex2Upgraded = upgradeQuery(eingangCube, ex2V1);
  eq("v2.upgrade.example_2", ex2Upgraded, ex2Expected);
  ok("v2.upgrade.example_2_valid_v2", cubeQueryV2Schema.safeParse(ex2Upgraded).success, true, cubeQueryV2Schema.safeParse(ex2Upgraded));

  // Concept Example 3: native v2 query (idempotence + spec round-trip)
  const ex3Parsed = cubeQueryV2Schema.safeParse({
    v: 2,
    measures: ["eingang", "geschlossen", "calc_krit_anteil"],
    rows: [{ dim: MEASURES_DIM }],
    columns: [{ dim: TIME_DIM_KEY }],
    pages: ["Team"],
    dimensions: {
      Time: {
        hierarchy: "default",
        mode: "all",
        expanded: [ALL_MEMBER_KEY, "Jahr:2026"],
        timeFilter: {
          from: { kind: "relative", offset: -30, unit: "day" },
          to: { kind: "relative", offset: 0, unit: "day" },
        },
      },
      Team: { mode: "all" },
    },
    hideEmpty: { rows: true },
    totals: { rows: false, columns: true },
    calculated: [
      {
        key: "calc_krit_anteil",
        label: "Anteil Kritisch",
        expr: 'if(eingang > 0, tuple(eingang, Prioritaet="Kritisch") / eingang * 100, 0)',
        format: { kind: "decPercent", decimals: 1, unit: "%" },
      },
    ],
  });
  ok("v2.upgrade.example_3_parses", ex3Parsed.success, true, ex3Parsed.success ? true : ex3Parsed.error.issues);
  if (ex3Parsed.success) {
    eq("v2.upgrade.idempotent_v2", upgradeQuery(eingangCube, ex3Parsed.data), ex3Parsed.data);
    eq("v2.upgrade.idempotent_upgraded_v1", upgradeQuery(eingangCube, ex1Upgraded), ex1Upgraded);
    const ex3Spec = querySpec(ex3Parsed.data);
    const ex3Back = parseQuerySpec(ex3Spec, { allowV2: true });
    ok(
      "v2.upgrade.v2_spec_roundtrip",
      ex3Back.ok && JSON.stringify(ex3Back.query) === JSON.stringify(ex3Parsed.data),
      ex3Parsed.data,
      ex3Back.ok ? ex3Back.query : ex3Back.error,
    );
  }

  // Legacy MDX -> fromMdx -> upgradeQuery
  const mdxV1 = fromMdx(parseMdx("SELECT {Measures.eingang} ON COLUMNS, {[Zeit].Members} ON ROWS FROM [eingang] WHERE [Team].[technical]"));
  const mdxV2 = upgradeQuery(eingangCube, mdxV1);
  eq("v2.upgrade.legacy_mdx", mdxV2, {
    v: 2,
    compat: "v1",
    measures: ["eingang"],
    rows: [{ dim: TIME_DIM_KEY, fixedLevel: "Zeit" }],
    columns: [{ dim: MEASURES_DIM }],
    pages: ["Team"],
    dimensions: {
      Time: { hierarchy: "legacy_week", mode: "level", level: "Zeit" },
      Team: { mode: "all", page: { members: [{ t: "m", k: "technical" }] } },
    },
  });

  // v1 cumulative gets scope: "dimension", drillDown cross-level filter keeps l: "Monat", cm_* gets t: "cm"
  const drillV1 = cubeQuerySchema.parse({
    measures: ["eingang"],
    rows: ["Zeit"],
    pages: ["Monat", "Prioritaet"],
    filters: [
      { dim: "Monat", members: ["Nov 2026"] },
      { dim: "Prioritaet", members: ["cm_dringend"] },
    ],
    calcs: [{ of: "eingang", fn: "cumulative" }],
    calculatedMembers: [{ dim: "Prioritaet", key: "cm_dringend", label: "Dringend", members: ["Kritisch", "Hoch"] }],
  });
  const drillV2 = upgradeQuery(eingangCube, drillV1);
  eq("v2.upgrade.drill_cm_and_cumulative", {
    timeDim: drillV2.dimensions.Time,
    prioDim: drillV2.dimensions.Prioritaet,
    calcs: drillV2.calcs,
  }, {
    timeDim: {
      hierarchy: "legacy_week",
      mode: "level",
      level: "Zeit",
      page: { members: [{ t: "m", k: "Nov 2026", l: "Monat" }] },
    },
    prioDim: {
      mode: "all",
      page: { members: [{ t: "cm", k: "cm_dringend" }] },
    },
    calcs: [{ of: "eingang", fn: "cumulative", scope: "dimension" }],
  });

  // Grouped non-time dimension (Person: firstname, lastname) preserves fixedLevel columns
  const personCube: CubeDef = {
    id: "person_test",
    label: "Person Test",
    description: "",
    dimensions: [
      { key: "firstname", label: "Firstname", group: "Person", levels: [{ key: "firstname", label: "Firstname" }, { key: "lastname", label: "Lastname" }] },
      { key: "lastname", label: "Lastname", group: "Person" },
    ],
    measures: [{ key: "n", label: "Anzahl", aggregate: "sum" }],
  };
  const personLogical = cubeLogicalDimensions(personCube);
  ok("v2.schema.logical_grouped_person", personLogical.length === 1 && personLogical[0]?.key === "Person" && personLogical[0]?.hierarchies[0]?.levels.length === 2);
  const personUp = upgradeQuery(personCube, cubeQuerySchema.parse({ measures: ["n"], rows: ["firstname", "lastname"] }));
  eq("v2.upgrade.grouped_fixed_levels", personUp.rows, [
    { dim: "Person", fixedLevel: "firstname" },
    { dim: "Person", fixedLevel: "lastname" },
  ]);

  // Every CUBE_LIMITS.v2 violation yields a German error message
  const limitCases: [string, unknown, string][] = [
    ["0 Kennzahlen", { v: 2, measures: [] }, "Mindestens eine Kennzahl"],
    [
      "13 Kennzahlen (> 12)",
      { v: 2, measures: Array.from({ length: CUBE_LIMITS.v2.measures + 1 }, (_, i) => `m${i}`) },
      "Maximal 12 Kennzahlen",
    ],
    [
      "5 Zeilendimensionen (> 4)",
      { v: 2, measures: ["eingang"], rows: Array.from({ length: CUBE_LIMITS.v2.axisDims + 1 }, (_, i) => ({ dim: `D${i}` })) },
      "Maximal 4 Dimensionen",
    ],
    [
      "5 Spaltendimensionen (> 4)",
      { v: 2, measures: ["eingang"], columns: Array.from({ length: CUBE_LIMITS.v2.axisDims + 1 }, (_, i) => ({ dim: `D${i}` })) },
      "Maximal 4 Dimensionen",
    ],
    [
      "9 platzierte Dimensionen gesamt (> 8)",
      {
        v: 2,
        measures: ["eingang"],
        rows: [{ dim: "R1" }, { dim: "R2" }, { dim: "R3" }, { dim: "R4" }],
        columns: [{ dim: "C1" }, { dim: "C2" }, { dim: "C3" }, { dim: MEASURES_DIM }],
        pages: ["P1"],
      },
      "Maximal 8 platzierte Dimensionen",
    ],
    [
      "9 Seitenfilter (> 8)",
      { v: 2, measures: ["eingang"], pages: Array.from({ length: CUBE_LIMITS.v2.pages + 1 }, (_, i) => `P${i}`) },
      "Maximal 8 Seitenfilter",
    ],
    [
      "201 aufgeklappte Elemente (> 200)",
      {
        v: 2,
        measures: ["eingang"],
        dimensions: { Time: { mode: "all", expanded: Array.from({ length: CUBE_LIMITS.v2.maxExpanded + 1 }, (_, i) => `Jahr:${2000 + i}`) } },
      },
      "Maximal 200 aufgeklappte",
    ],
    [
      "51 Lesezeichen (> 50)",
      {
        v: 2,
        measures: ["eingang"],
        dimensions: { Queue: { mode: "all", bookmarks: Array.from({ length: CUBE_LIMITS.v2.maxBookmarks + 1 }, (_, i) => ({ t: "m", k: `q${i}` })) } },
      },
      "Maximal 50 Lesezeichen",
    ],
    [
      "13 berechnete Spalten (> 12)",
      { v: 2, measures: ["eingang"], calcs: Array.from({ length: CUBE_LIMITS.v2.calcs + 1 }, () => ({ of: "eingang", fn: "pctOfTotal" })) },
      "Maximal 12 berechnete Spalten",
    ],
    [
      "17 berechnete Kennzahlen (> 16)",
      {
        v: 2,
        measures: ["eingang"],
        calculated: Array.from({ length: CUBE_LIMITS.v2.calculated + 1 }, (_, i) => ({ key: `calc_m${i}`, label: `M${i}`, expr: "eingang" })),
      },
      "Maximal 16 berechnete Kennzahlen",
    ],
    [
      "17 berechnete Mitglieder (> 16)",
      {
        v: 2,
        measures: ["eingang"],
        calculatedMembers: Array.from({ length: CUBE_LIMITS.v2.calculatedMembers + 1 }, (_, i) => ({
          dim: "Queue",
          key: `cm_q${i}`,
          label: `Q${i}`,
          members: ["VPS"],
        })),
      },
      "Maximal 16 berechnete Mitglieder",
    ],
    [
      "Formel > 500 Zeichen",
      {
        v: 2,
        measures: ["eingang"],
        calculated: [{ key: "calc_long", label: "Long", expr: "1+".repeat(251) + "1" }],
      },
      "Formel zu lang",
    ],
    [
      "21 Spalten mit Formatierungsregeln (> 20)",
      {
        v: 2,
        measures: ["eingang"],
        cellFormats: Array.from({ length: CUBE_LIMITS.v2.maxCellFormats + 1 }, (_, i) => ({
          measure: `m${i}`,
          rules: [{ kind: "exact", value: 1, tone: "good" }],
        })),
      },
      "Maximal 20 Spalten",
    ],
    [
      "11 Formatierungsregeln pro Spalte (> 10)",
      {
        v: 2,
        measures: ["eingang"],
        cellFormats: [
          {
            measure: "eingang",
            rules: Array.from({ length: CUBE_LIMITS.v2.maxFormatRulesPerCol + 1 }, (_, i) => ({ kind: "exact", value: i, tone: "good" })),
          },
        ],
      },
      "Maximal 10 Formatierungsregeln",
    ],
    [
      "Regex > 80 Zeichen",
      {
        v: 2,
        measures: ["eingang"],
        rowFilters: [{ target: "label", op: "matches", pattern: "a".repeat(CUBE_LIMITS.v2.maxRegexLen + 1) }],
      },
      "Suchmuster zu lang",
    ],
    [
      "ReDoS-Pattern (a+)+",
      {
        v: 2,
        measures: ["eingang"],
        rowFilters: [{ target: "label", op: "matches", pattern: "(a+)+" }],
      },
      "Suchmuster zu lang oder unzulässig komplex",
    ],
    [
      "301 ausgewählte Mitglieder (> 300)",
      {
        v: 2,
        measures: ["eingang"],
        dimensions: {
          Queue: {
            mode: "members",
            members: Array.from({ length: CUBE_LIMITS.filterMembers + 1 }, (_, i) => ({ t: "m", k: `q${i}` })),
          },
        },
      },
      "Maximal 300 einzelne Mitglieder",
    ],
    [
      "101 eigene Mitglieder-Beschriftungen (> 100)",
      {
        v: 2,
        measures: ["eingang"],
        memberLabels: {
          Queue: Object.fromEntries(Array.from({ length: CUBE_LIMITS.memberLabels + 1 }, (_, i) => [`q${i}`, `Q ${i}`])),
        },
      },
      "Maximal 100 eigene Mitglieder-Beschriftungen",
    ],
    [
      "limit > 500",
      { v: 2, measures: ["eingang"], limit: CUBE_LIMITS.limit + 1 },
      "Maximal 500 Zeilen als Limit",
    ],
    [
      "top.n > 500",
      { v: 2, measures: ["eingang"], top: { measure: "eingang", n: CUBE_LIMITS.limit + 1, dir: "top" } },
      "Maximal 500 Zeilen für Top/Bottom N",
    ],
    [
      "Ungültiges Kalenderdatum im timeFilter (2026-02-31)",
      {
        v: 2,
        measures: ["eingang"],
        dimensions: { Time: { mode: "all", timeFilter: { from: { kind: "exact", day: "2026-02-31" } } } },
      },
      "Ungültiges Datum",
    ],
  ];

  for (const [label, input, expectedSnippet] of limitCases) {
    const res = cubeQueryV2Schema.safeParse(input);
    const msg = res.success ? "" : (res.error.issues[0]?.message ?? "");
    ok(`v2.security.limit: ${label}`, !res.success && msg.includes(expectedSnippet), expectedSnippet, res.success ? "AKZEPTIERT" : msg);
  }

  // ReDoS helper direct assertions
  ok(
    "v2.security.redos_guard",
    isSafeRegexPattern("^VPS|Web$") &&
      isSafeRegexPattern("2026-0[12]") &&
      !isSafeRegexPattern("(a+)+") &&
      !isSafeRegexPattern("(a*)*b") &&
      !isSafeRegexPattern("(a|aa)+") &&
      !isSafeRegexPattern("(?=foo)bar") &&
      !isSafeRegexPattern("(a)\\1"),
    "safe patterns allowed, ReDoS/lookaround/backref rejected",
  );

  // maxSpecLen for v2 (24,000) vs v1 (12,000)
  const tooLongV2 = parseQuerySpec(`{"v":2,"measures":["${"a".repeat(CUBE_LIMITS.v2.maxSpecLen)}"]}`, { allowV2: true });
  ok("v2.security.limit: maxSpecLen 24.000", !tooLongV2.ok && tooLongV2.error.includes("zu lang"), "Die Abfrage ist zu lang.", tooLongV2.ok ? "AKZEPTIERT" : tooLongV2.error);
}

// ── 4. Active v2 engine, formula & postprocessing checks (15b-2) ─────────────

console.log("\n4. v2-Engine-Pipeline, Formelsprache & Postprocessing (15b-2)");

// v2.hier.expand_no_double_count
{
  const q = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["eingang"],
    rows: [{ dim: TIME_DIM_KEY }],
    columns: [{ dim: MEASURES_DIM }],
    dimensions: {
      Time: {
        hierarchy: "default",
        mode: "all",
        expanded: [ALL_MEMBER_KEY, "Jahr:2026", "Jahr:2026/Quartal:Q1 2026"],
      },
    },
  });
  const r = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, q, { today: FIXTURE_TODAY });
  eq(
    "v2.hier.expand_no_double_count",
    {
      rows: r.rows.map((row) => [row.label, row.values[0]]),
      depths: r.rows.map((row) => row.depths?.[0] ?? -1),
      expanded: r.rows.map((row) => row.expanded?.[0] ?? false),
      total: r.totals[0],
    },
    {
      rows: [
        ["All Time", 8],
        ["2025", 1],
        ["2026", 7],
        ["Q1 2026", 7],
        ["Jan 2026", 4],
        ["Feb 2026", 3],
      ],
      depths: [0, 1, 1, 2, 3, 3],
      expanded: [true, false, true, true, false, false],
      total: 8,
    },
  );
}

// v2.hier.deselect_expanded_parent
{
  const q = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["eingang"],
    rows: [{ dim: TIME_DIM_KEY }],
    columns: [{ dim: MEASURES_DIM }],
    dimensions: {
      Time: {
        hierarchy: "default",
        mode: "all",
        expanded: [ALL_MEMBER_KEY],
        hiddenParents: [ALL_MEMBER_KEY],
      },
    },
  });
  const r = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, q, { today: FIXTURE_TODAY });
  eq(
    "v2.hier.deselect_expanded_parent",
    {
      rows: r.rows.map((row) => [row.label, row.values[0]]),
      total: r.totals[0],
    },
    {
      rows: [
        ["2025", 1],
        ["2026", 7],
      ],
      total: 8,
    },
  );
}

// v2.measures.on_rows
{
  const q = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["eingang", "geschlossen", "schliessquote"],
    rows: [{ dim: MEASURES_DIM }],
    columns: [{ dim: TIME_DIM_KEY }],
    dimensions: { Time: { hierarchy: "default", mode: "level", level: "Monat" } },
    totals: { rows: false, columns: true },
  });
  const r = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, q, { today: FIXTURE_TODAY });
  const rowsByKey = Object.fromEntries(
    r.rows.map((row) => [row.keys[0] ?? "", { values: row.values, total: row.total?.[0] ?? null }]),
  );
  eq(
    "v2.measures.on_rows",
    {
      measuresAxis: r.measuresAxis,
      columns: r.columns,
      show: r.show,
      rows: rowsByKey,
    },
    {
      measuresAxis: "rows",
      columns: ["Dez 2025", "Jan 2026", "Feb 2026"],
      show: { totalRow: false, totalColumn: true },
      rows: {
        eingang: { values: [1, 4, 3], total: 8 },
        geschlossen: { values: [1, 3, 2], total: 6 },
        schliessquote: { values: [100, 75, 66.7], total: 75 },
      },
    },
  );
}

// v2.measures.on_pages
{
  const q = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["loesung_avg"],
    rows: [{ dim: "Queue" }],
    columns: [{ dim: "Prioritaet" }],
    pages: [MEASURES_DIM],
    dimensions: {
      Queue: { mode: "level", level: "Queue" },
      Prioritaet: { mode: "level", level: "Prioritaet" },
      Measures: { mode: "all", page: { members: [{ t: "m", k: "loesung_avg" }] } },
    },
    totals: { rows: true, columns: true },
  });
  const r = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, q, { today: FIXTURE_TODAY });
  const kritIdx = r.columnMeta.findIndex((c) => c.member === "Kritisch");
  const hochIdx = r.columnMeta.findIndex((c) => c.member === "Hoch");
  const vpsRow = r.rows.find((row) => row.keys[0] === "VPS");
  eq(
    "v2.measures.on_pages",
    {
      measuresAxis: r.measuresAxis,
      vpsKritisch: kritIdx >= 0 ? (vpsRow?.values[kritIdx] ?? null) : null,
      vpsHoch: hochIdx >= 0 ? (vpsRow?.values[hochIdx] ?? null) : null,
      vpsTotal: vpsRow?.total?.[0] ?? null,
      grandTotal: r.grandTotal?.[0] ?? null,
    },
    {
      measuresAxis: "pages",
      vpsKritisch: 10,
      vpsHoch: 20,
      vpsTotal: 15,
      grandTotal: 20,
    },
  );
}

// v2.axes.multi_dim_columns (engine result verified in 15b-2; 3-level cubeTable layout in 15b-3)
{
  const q = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["eingang"],
    rows: [{ dim: "Queue" }, { dim: "assignee" }, { dim: TIME_DIM_KEY }],
    columns: [{ dim: "Team" }, { dim: "Prioritaet" }, { dim: MEASURES_DIM }],
    dimensions: {
      Queue: { mode: "level", level: "Queue" },
      assignee: { mode: "level", level: "assignee" },
      Time: { hierarchy: "default", mode: "level", level: "Jahr" },
      Team: { mode: "level", level: "Team" },
      Prioritaet: { mode: "level", level: "Prioritaet" },
    },
  });
  const r = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, q, { today: FIXTURE_TODAY });
  const cellSum = r.rows.reduce((s, row) => s + row.values.reduce<number>((a, v) => a + (v ?? 0), 0), 0);
  const totalSum = r.totals.reduce<number>((a, v) => a + (v ?? 0), 0);
  eq(
    "v2.axes.multi_dim_columns (Engine-Ergebnis 3×3 Achsen)",
    {
      rowDims: r.rowFields.length,
      colDims: r.columnFields?.length ?? 0,
      rowCount: r.rows.length,
      colCount: r.columnMeta.length,
      coordsOk: r.columnMeta.every((c) => c.coord?.length === 3 && c.coordLabels?.length === 3),
      cellSum,
      totalSum,
    },
    {
      rowDims: 3,
      colDims: 3,
      rowCount: 7,
      colCount: 6,
      coordsOk: true,
      cellSum: 8,
      totalSum: 8,
    },
  );
  const t = cubeTable(r);
  const csvHead = resultCsv(r).split("\r\n")[0] ?? "";
  eq(
    "v2.axes.multi_dim_columns: cubeTable 3-stufige Spaltengruppen",
    {
      rowHeads: t.rowHeads,
      rowHeadLabels: t.rowHeadLabels,
      columnLevels: t.columnLevels,
      headRows: t.head.length,
      gridError: gridError(t),
      topGroups: t.head[1]?.map((c) => [c.text, c.colSpan]) ?? [],
      above: above(t),
      csvHead,
    },
    {
      rowHeads: 3,
      rowHeadLabels: ["Queue", "Bearbeiter", "Jahr"],
      columnLevels: 3,
      headRows: 4,
      gridError: null,
      topGroups: [
        ["tech", 3],
        ["basic", 3],
      ],
      above: [
        ["Team · Priorität", "tech", "Kritisch", "Eingang"],
        ["Team · Priorität", "tech", "Hoch", "Eingang"],
        ["Team · Priorität", "tech", "Normal", "Eingang"],
        ["Team · Priorität", "basic", "Kritisch", "Eingang"],
        ["Team · Priorität", "basic", "Hoch", "Eingang"],
        ["Team · Priorität", "basic", "Normal", "Eingang"],
      ],
      csvHead:
        "Queue;Bearbeiter;Jahr;Team: tech · Priorität: Kritisch · Eingang;Team: tech · Priorität: Hoch · Eingang;Team: tech · Priorität: Normal · Eingang;Team: basic · Priorität: Kritisch · Eingang;Team: basic · Priorität: Hoch · Eingang;Team: basic · Priorität: Normal · Eingang",
    },
  );
}

// v2.expr.tuple_and_all
{
  const q = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["calc_krit_share"],
    rows: [{ dim: "Queue" }],
    columns: [{ dim: MEASURES_DIM }],
    dimensions: { Queue: { mode: "level", level: "Queue" } },
    calculated: [
      {
        key: "calc_krit_share",
        label: "Anteil Kritisch",
        expr: 'tuple(eingang, Prioritaet="Kritisch") / eingang * 100',
        decimals: 1,
        unit: "%",
      },
    ],
  });
  const r = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, q, { today: FIXTURE_TODAY });
  eq(
    "v2.expr.tuple_and_all: tuple(eingang, Prioritaet=\"Kritisch\")",
    {
      rows: Object.fromEntries(r.rows.map((row) => [row.keys[0] ?? "", row.values[0] ?? null])),
      total: r.totals[0] ?? null,
    },
    {
      rows: { VPS: 33.3, Web: 50, Billing: 0, Account: 100 },
      total: 37.5,
    },
  );

  // tuple(..., Prioritaet=ALL) escapes active page filter on Prioritaet
  const qAll = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["eingang", "calc_all_prio"],
    rows: [{ dim: "Queue" }],
    columns: [{ dim: MEASURES_DIM }],
    pages: ["Prioritaet"],
    dimensions: {
      Queue: { mode: "level", level: "Queue" },
      Prioritaet: { mode: "all", page: { members: [{ t: "m", k: "Kritisch" }] } },
    },
    calculated: [{ key: "calc_all_prio", label: "Alle Prios", expr: "tuple(eingang, Prioritaet=ALL)", decimals: 0 }],
  });
  const rAll = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, qAll, { today: FIXTURE_TODAY });
  eq(
    "v2.expr.tuple_and_all: tuple(eingang, Prioritaet=ALL) übergeht Seitenfilter",
    {
      rows: Object.fromEntries(rAll.rows.map((row) => [row.keys[0] ?? "", row.values])),
      totals: rAll.totals,
    },
    {
      rows: { VPS: [1, 3], Web: [1, 2], Account: [1, 1] },
      totals: [3, 6],
    },
  );
}

// v2.expr.if_and_div0
{
  const q = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["calc_fast", "calc_safe_div0"],
    rows: [{ dim: "Queue" }],
    columns: [{ dim: MEASURES_DIM }],
    dimensions: { Queue: { mode: "level", level: "Queue" } },
    calculated: [
      { key: "calc_fast", label: "Schnell", expr: "if(loesung_avg <= 20, 1, 0)", decimals: 0 },
      { key: "calc_safe_div0", label: "Safe Div0", expr: "if(0 > 0, 1 / 0, 99)", decimals: 0 },
    ],
  });
  const r = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, q, { today: FIXTURE_TODAY });
  eq(
    "v2.expr.if_and_div0",
    {
      fastByQueue: Object.fromEntries(r.rows.map((row) => [row.keys[0] ?? "", row.values[0] ?? null])),
      fastTotal: r.totals[0] ?? null,
      safeDiv0Rows: r.rows.map((row) => row.values[1] ?? null),
      safeDiv0Total: r.totals[1] ?? null,
    },
    {
      fastByQueue: { VPS: 1, Web: 0, Billing: 0, Account: 1 },
      fastTotal: 1,
      safeDiv0Rows: [99, 99, 99, 99],
      safeDiv0Total: 99,
    },
  );
}

// v2.expr.prev_and_cumulative
{
  const q = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["calc_prev", "calc_backlog"],
    rows: [{ dim: TIME_DIM_KEY }],
    columns: [{ dim: MEASURES_DIM }],
    dimensions: { Time: { hierarchy: "default", mode: "level", level: "Monat" } },
    calculated: [
      { key: "calc_prev", label: "Vorperiode", expr: "prevPeriod(eingang)", decimals: 0 },
      { key: "calc_backlog", label: "Bestand", expr: "cumulative(eingang) - cumulative(geschlossen)", decimals: 0 },
    ],
  });
  const r = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, q, { today: FIXTURE_TODAY });
  eq(
    "v2.expr.prev_and_cumulative",
    {
      prevPeriod: r.rows.map((row) => row.values[0] ?? null),
      backlog: Object.fromEntries(r.rows.map((row) => [row.keys[0] ?? "", row.values[1] ?? null])),
    },
    {
      prevPeriod: [null, 1, 4],
      backlog: { "Dez 2025": 0, "Jan 2026": 1, "Feb 2026": 2 },
    },
  );
}

// v2.calc.stat_and_trend
{
  const q = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["eingang"],
    rows: [{ dim: "Queue" }],
    columns: [{ dim: MEASURES_DIM }],
    dimensions: { Queue: { mode: "level", level: "Queue" } },
    calcs: [
      { of: "eingang", fn: "statAvg" },
      { of: "eingang", fn: "statMedian" },
      { of: "eingang", fn: "statMin" },
      { of: "eingang", fn: "statMax" },
      { of: "eingang", fn: "linearTrend" },
    ],
  });
  const r = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, q, { today: FIXTURE_TODAY });
  eq(
    "v2.calc.stat_and_trend",
    {
      eingang: r.rows.map((row) => row.values[0]),
      statAvg: r.rows.map((row) => row.values[1]),
      statMedian: r.rows.map((row) => row.values[2]),
      statMin: r.rows.map((row) => row.values[3]),
      statMax: r.rows.map((row) => row.values[4]),
      linearTrend: r.rows.map((row) => row.values[5]),
    },
    {
      eingang: [3, 2, 2, 1],
      statAvg: [2, 2, 2, 2],
      statMedian: [2, 2, 2, 2],
      statMin: [1, 1, 1, 1],
      statMax: [3, 3, 3, 3],
      linearTrend: [2.9, 2.3, 1.7, 1.1],
    },
  );
}

// v2.top.all_others
{
  const q = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["eingang", "geschlossen", "schliessquote", "loesung_avg"],
    rows: [{ dim: "Queue" }],
    columns: [{ dim: MEASURES_DIM }],
    dimensions: { Queue: { mode: "level", level: "Queue" } },
    top: { measure: "eingang", n: 2, dir: "top", others: true },
  });
  const r = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, q, { today: FIXTURE_TODAY });
  eq(
    "v2.top.all_others",
    {
      rows: Object.fromEntries(r.rows.map((row) => [row.label, row.values])),
      othersFlag: r.rows.find((row) => row.label === "All others")?.isOthers === true,
      total: r.totals,
    },
    {
      rows: {
        VPS: [3, 2, 66.7, 15],
        Web: [2, 1, 50, 30],
        "All others": [3, 3, 100, 20],
      },
      othersFlag: true,
      total: [8, 6, 75, 20],
    },
  );
}

// v2.hide_empty_vs_nonempty
{
  const baseSpec = {
    v: 2 as const,
    measures: ["calc_open_nz"],
    rows: [{ dim: "Queue" }],
    columns: [{ dim: MEASURES_DIM }],
    dimensions: { Queue: { mode: "level" as const, level: "Queue" } },
    nonEmpty: { rows: true },
    calculated: [{ key: "calc_open_nz", label: "Offen NZ", expr: "nonzero(eingang - geschlossen)", decimals: 0 }],
  };
  const rNonEmptyOnly = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, cubeQueryV2Schema.parse(baseSpec), { today: FIXTURE_TODAY });
  const rHideEmpty = executeQuery(
    FIXTURE_CUBE,
    FIXTURE_INDEX,
    cubeQueryV2Schema.parse({ ...baseSpec, hideEmpty: { rows: true } }),
    { today: FIXTURE_TODAY },
  );
  eq(
    "v2.hide_empty_vs_nonempty",
    {
      nonEmptyOnly: rNonEmptyOnly.rows.map((row) => [row.label, row.values[0]]),
      withHideEmpty: rHideEmpty.rows.map((row) => [row.label, row.values[0]]),
    },
    {
      nonEmptyOnly: [
        ["VPS", 1],
        ["Web", 1],
        ["Billing", null],
        ["Account", null],
      ],
      withHideEmpty: [
        ["VPS", 1],
        ["Web", 1],
      ],
    },
  );
}

// v2.pages.cascading_nonempty
{
  const q = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["eingang"],
    rows: [{ dim: "Prioritaet" }],
    columns: [{ dim: MEASURES_DIM }],
    pages: ["Team", "Queue"],
    nonEmpty: { pages: true },
    dimensions: {
      Prioritaet: { mode: "level", level: "Prioritaet" },
      Team: { mode: "all", page: { members: [{ t: "m", k: "basic" }] } },
      Queue: { mode: "all" },
    },
  });
  const opts = cascadingPageMembers(FIXTURE_CUBE, FIXTURE_INDEX, q, { today: FIXTURE_TODAY });
  eq(
    "v2.pages.cascading_nonempty",
    {
      availableTeams: opts.Team?.keys ?? [],
      availableQueues: opts.Queue?.keys ?? [],
    },
    {
      availableTeams: ["tech", "basic"],
      availableQueues: ["Billing", "Account"],
    },
  );
}

// v2.format.first_match_wins
{
  const qRules = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["eingang"],
    rows: [{ dim: "Queue" }],
    columns: [{ dim: MEASURES_DIM }],
    dimensions: { Queue: { mode: "level", level: "Queue" } },
    cellFormats: [
      {
        measure: "eingang",
        rules: [
          { kind: "range", min: 2, max: 3, tone: "good" },
          { kind: "range", min: 1, max: 3, tone: "warn" },
          { kind: "heatmap", lowTone: "muted", highTone: "accent" },
        ],
      },
    ],
  });
  const rRules = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, qRules, { today: FIXTURE_TODAY });
  const qHeat = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["eingang"],
    rows: [{ dim: "Queue" }],
    columns: [{ dim: MEASURES_DIM }],
    dimensions: { Queue: { mode: "level", level: "Queue" } },
    cellFormats: [
      {
        measure: "eingang",
        rules: [{ kind: "heatmap", lowTone: "muted", highTone: "accent" }],
      },
    ],
  });
  const rHeat = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, qHeat, { today: FIXTURE_TODAY });
  const toneSet = new Set<string>(FORMAT_TONES);
  const allStyles = [...rRules.rows, ...rHeat.rows].flatMap((row) => row.cellFormats ?? []).filter((s) => s !== null);
  eq(
    "v2.format.first_match_wins",
    {
      ruleTones: rRules.rows.map((row) => row.cellFormats?.[0]?.tone ?? null),
      heatIntensities: rHeat.rows.map((row) => row.cellFormats?.[0]?.intensity ?? null),
      allValidTokens: allStyles.every((s) => s !== null && toneSet.has(s.tone)),
      noHexValues: !JSON.stringify(allStyles).includes("#"),
    },
    {
      ruleTones: ["good", "good", "good", "warn"],
      heatIntensities: [1, 0.5, 0.5, 0],
      allValidTokens: true,
      noHexValues: true,
    },
  );
}

// v2.upgrade.v1_parity
{
  const rows = sampleRows();
  const parityQueries: { cubeId: string; team: "technical" | "basic"; q: CubeQuery }[] = [
    {
      cubeId: "eingang",
      team: "technical",
      q: cubeQuerySchema.parse({
        measures: ["eingang", "geschlossen", "schliessquote"],
        rows: ["Zeit"],
        calcs: [
          { of: "eingang", fn: "cumulative" },
          { of: "eingang", fn: "prevChangePct" },
        ],
      }),
    },
    {
      cubeId: "eingang",
      team: "technical",
      q: cubeQuerySchema.parse({
        measures: ["eingang", "loesungszeit"],
        rows: ["Queue"],
        columns: ["Prioritaet"],
        totalColumn: true,
        sort: { by: "eingang", dir: "desc", total: true },
      }),
    },
    {
      cubeId: "eingang",
      team: "technical",
      q: cubeQuerySchema.parse({
        measures: ["eingang"],
        rows: ["Queue"],
        top: { measure: "eingang", n: 2, dir: "top" },
        calcs: [{ of: "eingang", fn: "pctOfTotal" }],
      }),
    },
    {
      cubeId: "eingang",
      team: "technical",
      q: cubeQuerySchema.parse({
        measures: ["eingang"],
        rows: ["Prioritaet"],
        calculatedMembers: [{ dim: "Prioritaet", key: "cm_dringend", label: "Dringend", members: ["Kritisch", "Hoch"] }],
      }),
    },
    {
      cubeId: "tickets",
      team: "basic",
      q: cubeQuerySchema.parse({
        measures: ["offene", "alter_avg"],
        rows: ["Queue", "Alter"],
        filters: [{ dim: "Prioritaet", members: ["Kritisch", "Hoch"] }],
        pages: ["Prioritaet"],
      }),
    },
    {
      cubeId: "tickets",
      team: "basic",
      q: cubeQuerySchema.parse({
        measures: ["offene"],
        rows: ["Queue"],
        showEmpty: true,
        filters: [{ dim: "Prioritaet", members: ["Kritisch"] }],
      }),
    },
    {
      cubeId: "mitarbeiter",
      team: "technical",
      q: cubeQuerySchema.parse({
        measures: ["geschlossen", "reopen"],
        rows: ["Mitglied"],
        limit: 5,
        sort: { by: "geschlossen", dir: "desc" },
      }),
    },
  ];

  let allSame = true;
  let firstDiff = "";
  for (const item of parityQueries) {
    const def = BUILTIN_DEFINITIONS.find((d) => d.id === item.cubeId);
    const cube = getCube(item.cubeId);
    if (!def || !cube) {
      allSame = false;
      firstDiff = `missing cube ${item.cubeId}`;
      break;
    }
    const facts = sampleFacts(item.cubeId, item.team);
    const idx = buildCubeIndex(def, rows, [item.team], cube);
    const rV1 = executeQuery(cube, facts, item.q);
    const rUp = executeQuery(cube, facts, upgradeQuery(cube, item.q));
    const rIdx = executeQuery(cube, idx, item.q);
    const sV1 = stableStringify(rV1);
    if (sV1 !== stableStringify(rUp) || sV1 !== stableStringify(rIdx)) {
      allSame = false;
      firstDiff = `${item.cubeId}/${item.team}`;
      break;
    }
  }

  // Legacy MDX parity against upgraded v2
  const eingangCube = getCube("eingang");
  let mdxParity = false;
  if (eingangCube) {
    const facts = sampleFacts("eingang", "technical");
    const parsedMdx = parseMdx("SELECT {Measures.eingang, Measures.schliessquote} ON COLUMNS, {[Zeit].Members} ON ROWS FROM [eingang]");
    const rMdx = executeMdx(eingangCube, facts, parsedMdx);
    const rUpMdx = executeQuery(eingangCube, facts, upgradeQuery(eingangCube, fromMdx(parsedMdx)));
    mdxParity = stableStringify(rMdx) === stableStringify(rUpMdx);
  }
  ok("v2.upgrade.v1_parity (v1 === upgradeQuery === CubeIndex & MDX)", allSame && mdxParity, "0 Abweichungen", firstDiff || (mdxParity ? "ok" : "MDX weicht ab"));
}

// v2.security.limits_and_sandbox
{
  const unknownTupleErr = cubeQueryError(
    FIXTURE_CUBE,
    cubeQueryV2Schema.parse({
      v: 2,
      measures: ["calc_bad_dim"],
      calculated: [{ key: "calc_bad_dim", label: "Bad Dim", expr: 'tuple(eingang, Unbekannt="x")' }],
    }),
  );
  ok("v2.security: unbekannte Dimension in tuple() abgewiesen", unknownTupleErr !== null && unknownTupleErr.includes("Unbekannte Dimension"), "Unbekannte Dimension", unknownTupleErr);

  const cycleErr = cubeQueryError(
    FIXTURE_CUBE,
    cubeQueryV2Schema.parse({
      v: 2,
      measures: ["calc_a"],
      calculated: [
        { key: "calc_a", label: "A", expr: "if(eingang > 0, tuple(calc_b, Prioritaet=ALL), 0)" },
        { key: "calc_b", label: "B", expr: "calc_a + 1" },
      ],
    }),
  );
  ok("v2.security: Zyklus durch tuple()/if() abgewiesen", cycleErr !== null && cycleErr.includes("Zirkul"), "Zirkuläre Abhängigkeit", cycleErr);

  const deepParenErr = cubeQueryError(
    FIXTURE_CUBE,
    cubeQueryV2Schema.parse({
      v: 2,
      measures: ["calc_deep"],
      calculated: [{ key: "calc_deep", label: "Deep", expr: "(".repeat(18) + "eingang" + ")".repeat(18) }],
    }),
  );
  const deepCallErr = cubeQueryError(
    FIXTURE_CUBE,
    cubeQueryV2Schema.parse({
      v: 2,
      measures: ["calc_deep2"],
      calculated: [{ key: "calc_deep2", label: "Deep2", expr: "abs(".repeat(17) + "eingang" + ")".repeat(17) }],
    }),
  );
  ok(
    "v2.security: maxAstDepth (>16) bei Klammern & Funktionsaufrufen abgewiesen",
    deepParenErr !== null && deepParenErr.includes("zu tief") && deepCallErr !== null && deepCallErr.includes("zu tief"),
    "zu tief verschachtelt",
    `${deepParenErr} | ${deepCallErr}`,
  );

  // maxTupleLookups budget enforcement
  let lookupErr = "";
  try {
    const qLookup = cubeQueryV2Schema.parse({
      v: 2,
      measures: ["calc_t"],
      rows: [{ dim: "Queue" }],
      columns: [{ dim: MEASURES_DIM }],
      dimensions: { Queue: { mode: "level", level: "Queue" } },
      calculated: [{ key: "calc_t", label: "T", expr: 'tuple(eingang, Prioritaet="Kritisch") + tuple(eingang, Prioritaet="Hoch")' }],
    });
    executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, qLookup, { today: FIXTURE_TODAY, maxTupleLookups: 2 });
  } catch (e) {
    lookupErr = e instanceof MdxQueryError ? e.message : String(e);
  }
  ok("v2.security: maxTupleLookups-Budget wirft deutsche MdxQueryError", lookupErr.includes("Tupel-Zugriffe"), "Tupel-Zugriffe", lookupErr);

  // maxCells (> 40,000) enforcement: 600 rows x 70 cols = 42,000 cells
  const bigCube: CubeDef = {
    id: "big_test",
    label: "Big",
    description: "",
    dimensions: [
      { key: "R", label: "Row" },
      { key: "C", label: "Col" },
    ],
    measures: [{ key: "n", label: "N", aggregate: "sum" }],
  };
  const bigFacts = Array.from({ length: 600 }, (_, i) => ({
    dims: { R: `r${i}`, C: `c${i % 70}` },
    measure: "n",
    value: 1,
  }));
  let cellsErr = "";
  try {
    const qBig = cubeQueryV2Schema.parse({
      v: 2,
      measures: ["n"],
      rows: [{ dim: "R" }],
      columns: [{ dim: "C" }, { dim: MEASURES_DIM }],
      dimensions: { R: { mode: "level", level: "R" }, C: { mode: "level", level: "C" } },
    });
    executeQuery(bigCube, bigFacts, qBig);
  } catch (e) {
    cellsErr = e instanceof MdxQueryError ? e.message : String(e);
  }
  ok("v2.security: maxCells (>40.000) wirft deutsche MdxQueryError", cellsErr.includes("40.000 Zellen"), "40.000 Zellen", cellsErr);

  // cubeScope isolation: team-scoped index never leaks other teams even with `tuple(..., Team=ALL)`
  const basicOnlyIndex = buildCubeIndex(FIXTURE_DEF, FIXTURE_ROWS, ["basic"], FIXTURE_CUBE);
  const qScope = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["eingang", "calc_all_teams"],
    rows: [{ dim: "Queue" }],
    columns: [{ dim: MEASURES_DIM }],
    dimensions: { Queue: { mode: "level", level: "Queue" } },
    calculated: [{ key: "calc_all_teams", label: "Alle Teams", expr: "tuple(eingang, Team=ALL)", decimals: 0 }],
  });
  const rScope = executeQuery(FIXTURE_CUBE, basicOnlyIndex, qScope, { today: FIXTURE_TODAY });
  eq(
    "v2.security: cubeScope-Isolation auch bei tuple(eingang, Team=ALL)",
    {
      queues: rScope.rows.map((row) => row.keys[0]),
      totals: rScope.totals,
    },
    {
      queues: ["Billing", "Account"],
      totals: [3, 3],
    },
  );
}

// ── 5. Edge-case & extended formula checks (verify-without-shell) ────────────

console.log("\n5. Randfaelle & erweiterte Formelsprache (15b-2)");

// Edge 1: Empty result (impossible page filter)
{
  const q = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["eingang", "schliessquote"],
    rows: [{ dim: "Queue" }],
    pages: ["Queue"],
    dimensions: {
      Queue: { mode: "level", level: "Queue", page: { members: [{ t: "m", k: "GibtEsNicht" }] } },
    },
  });
  const r = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, q, { today: FIXTURE_TODAY });
  eq("v2.edge.empty_result", { rows: r.rows.length, totals: r.totals }, { rows: 0, totals: [null, null] });
}

// Edge 2: Single row (% of total = 100, prev = null, stats & linearTrend = value)
{
  const q = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["eingang"],
    rows: [{ dim: "Queue" }],
    pages: ["Queue"],
    dimensions: {
      Queue: { mode: "level", level: "Queue", page: { members: [{ t: "m", k: "Account" }] } },
    },
    calcs: [
      { of: "eingang", fn: "pctOfTotal" },
      { of: "eingang", fn: "prev" },
      { of: "eingang", fn: "statMedian" },
      { of: "eingang", fn: "linearTrend" },
    ],
  });
  const r = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, q, { today: FIXTURE_TODAY });
  eq(
    "v2.edge.single_row",
    { values: r.rows[0]?.values ?? [], totals: r.totals },
    { values: [1, 100, null, 1, 1], totals: [1, 100, null, null, null] },
  );
}

// Edge 3: null vs 0 (`isEmpty`, `emptyAsZero`, `nonzero`) & division by zero
{
  const q = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["geschlossen", "calc_isempty_cl", "calc_isempty_zero", "calc_div0"],
    rows: [{ dim: "Queue" }],
    pages: ["Prioritaet"],
    calcs: [{ of: "geschlossen", fn: "emptyAsZero" }],
    dimensions: {
      Queue: { mode: "level", level: "Queue" },
      Prioritaet: { mode: "all", page: { members: [{ t: "m", k: "Normal" }] } },
    },
    nonEmpty: { rows: false },
    calculated: [
      { key: "calc_isempty_cl", label: "Leer?", expr: "isEmpty(geschlossen)", decimals: 0 },
      { key: "calc_isempty_zero", label: "0 Leer?", expr: "isEmpty(0)", decimals: 0 },
      { key: "calc_div0", label: "Div0", expr: "eingang / 0", decimals: 1 },
    ],
  });
  const r = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, q, { today: FIXTURE_TODAY });
  const byQ = Object.fromEntries(r.rows.map((row) => [row.keys[0] ?? "", row.values]));
  // Under Prioritaet="Normal": VPS has 0 closed (null -> emptyAsZero=0, isEmpty=1), Billing has 1 closed (isEmpty=0)
  eq(
    "v2.edge.null_vs_zero_and_div0",
    {
      VPS: byQ.VPS,
      Billing: byQ.Billing,
    },
    {
      VPS: [null, 0, 1, 0, null],
      Billing: [1, 1, 0, 0, null],
    },
  );
}

// Edge 4: Dimension on axis AND in page filter simultaneously + tuple escape
{
  const q = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["eingang", "calc_all_q"],
    rows: [{ dim: "Queue" }],
    pages: ["Queue"],
    dimensions: {
      Queue: {
        mode: "level",
        level: "Queue",
        page: { members: [{ t: "m", k: "VPS" }, { t: "m", k: "Web" }] },
      },
    },
    calculated: [{ key: "calc_all_q", label: "Alle Queues", expr: "tuple(eingang, Queue=ALL)", decimals: 0 }],
  });
  const r = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, q, { today: FIXTURE_TODAY });
  eq(
    "v2.edge.dim_on_axis_and_page",
    r.rows.map((row) => [row.keys[0], row.values]),
    [
      ["VPS", [3, 8]],
      ["Web", [2, 8]],
    ],
  );
}

// Edge 5: Sorting ties preserve canonical dimension order (Web=2 stays before Billing=2)
{
  const qDesc = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["eingang"],
    rows: [{ dim: "Queue" }],
    dimensions: { Queue: { mode: "level", level: "Queue" } },
    sort: { by: "eingang", dir: "desc" },
  });
  const qAsc = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["eingang"],
    rows: [{ dim: "Queue" }],
    dimensions: { Queue: { mode: "level", level: "Queue" } },
    sort: { by: "eingang", dir: "asc" },
  });
  const rDesc = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, qDesc, { today: FIXTURE_TODAY });
  const rAsc = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, qAsc, { today: FIXTURE_TODAY });
  eq(
    "v2.edge.sorting_ties_stable",
    {
      desc: rDesc.rows.map((row) => row.keys[0]),
      asc: rAsc.rows.map((row) => row.keys[0]),
    },
    {
      desc: ["VPS", "Web", "Billing", "Account"],
      asc: ["Account", "Web", "Billing", "VPS"],
    },
  );
}

// Edge 6: Extended formula operators & functions (floor, ceil, and/or/not/<>, parent, shift, movingAvg)
{
  const qMath = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["calc_fl", "calc_cl", "calc_and", "calc_or"],
    rows: [{ dim: "Queue" }],
    dimensions: { Queue: { mode: "level", level: "Queue" } },
    calculated: [
      { key: "calc_fl", label: "Floor", expr: "floor(eingang / 2)", decimals: 0 },
      { key: "calc_cl", label: "Ceil", expr: "ceil(eingang / 2)", decimals: 0 },
      { key: "calc_and", label: "And", expr: "if(eingang >= 2 and geschlossen <> 1, 1, 0)", decimals: 0 },
      { key: "calc_or", label: "Or", expr: "if(not (eingang > 1) or geschlossen = 1, 1, 0)", decimals: 0 },
    ],
  });
  const rMath = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, qMath, { today: FIXTURE_TODAY });
  eq(
    "v2.expr.floor_ceil_and_logic",
    rMath.rows.map((row) => [row.keys[0], row.values]),
    [
      ["VPS", [1, 2, 1, 0]],
      ["Web", [1, 1, 0, 1]],
      ["Billing", [1, 1, 1, 0]],
      ["Account", [0, 1, 0, 1]],
    ],
  );

  const qTimeFns = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["calc_parent", "calc_shift", "calc_mavg"],
    rows: [{ dim: TIME_DIM_KEY }],
    dimensions: { Time: { hierarchy: "default", mode: "level", level: "Monat" } },
    calculated: [
      { key: "calc_parent", label: "Quartal", expr: "parent(eingang, Time)", decimals: 0 },
      { key: "calc_shift", label: "Shift -1M", expr: 'shift(eingang, "Monat", -1)', decimals: 0 },
      { key: "calc_mavg", label: "MAvg 2", expr: "movingAvg(eingang, 2)", decimals: 1 },
    ],
  });
  const rTimeFns = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, qTimeFns, { today: FIXTURE_TODAY });
  eq(
    "v2.expr.parent_shift_movingAvg",
    rTimeFns.rows.map((row) => [row.keys[0], row.values]),
    [
      ["Dez 2025", [1, null, 1]],
      ["Jan 2026", [7, 1, 2.5]],
      ["Feb 2026", [7, 4, 3.5]],
    ],
  );
}

// Edge 7: Formula calculated member in page filter + label regex filter + relative chips & timeFilter
{
  const qPageFormula = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["eingang"],
    rows: [{ dim: "Queue" }],
    pages: ["Team"],
    dimensions: {
      Queue: { mode: "level", level: "Queue" },
      Team: { mode: "all", page: { members: [{ t: "cm", k: "cm_diff" }] } },
    },
    calculatedMembers: [{ dim: "Team", key: "cm_diff", label: "Tech - Basic", expr: "[tech] - [basic]" }],
  });
  const rPageFormula = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, qPageFormula, { today: FIXTURE_TODAY });
  eq(
    "v2.edge.formula_cm_in_page_filter",
    {
      rows: Object.fromEntries(rPageFormula.rows.map((row) => [row.keys[0] ?? "", row.values[0]])),
      total: rPageFormula.totals[0],
    },
    {
      rows: { VPS: 3, Web: 2, Billing: -2, Account: -1 },
      total: 2,
    },
  );

  const qLabelRe = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["eingang"],
    rows: [{ dim: "Queue" }],
    dimensions: { Queue: { mode: "level", level: "Queue" } },
    rowFilters: [{ target: "label", op: "matches", pattern: "^(VPS|Acc)" }],
  });
  const rLabelRe = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, qLabelRe, { today: FIXTURE_TODAY });
  eq(
    "v2.edge.label_regex_filter",
    { rows: rLabelRe.rows.map((row) => row.label), total: rLabelRe.totals[0] },
    { rows: ["VPS", "Account"], total: 4 },
  );

  const qRelTime = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["eingang"],
    rows: [{ dim: TIME_DIM_KEY }],
    dimensions: {
      Time: {
        mode: "members",
        members: [
          { t: "rel", id: "prev_month" },
          { t: "rel", id: "current_month" },
        ],
      },
    },
  });
  const rRelTime = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, qRelTime, { today: FIXTURE_TODAY });
  eq(
    "v2.edge.relative_time_chips_execute",
    { rows: rRelTime.rows.map((row) => [row.label, row.values[0]]), total: rRelTime.totals[0] },
    {
      rows: [
        ["Previous month", 4],
        ["Current month", 3],
      ],
      total: 7,
    },
  );

  const qTimeFilter = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["eingang"],
    rows: [{ dim: "Queue" }],
    dimensions: {
      Queue: { mode: "level", level: "Queue" },
      Time: {
        mode: "all",
        timeFilter: {
          from: { kind: "exact", day: "2026-01-01" },
          to: { kind: "exact", day: "2026-01-31" },
        },
      },
    },
  });
  const rTimeFilter = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, qTimeFilter, { today: FIXTURE_TODAY });
  eq(
    "v2.edge.time_filter_execute",
    {
      rows: Object.fromEntries(rTimeFilter.rows.map((row) => [row.keys[0] ?? "", row.values[0]])),
      total: rTimeFilter.totals[0],
    },
    {
      rows: { VPS: 1, Web: 2, Billing: 1 },
      total: 4,
    },
  );
}

// Keep unused-check clean if `calcKey` is referenced for v2 calc-column checks
{
  const qCalcFilter = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["eingang"],
    rows: [{ dim: "Queue" }],
    dimensions: { Queue: { mode: "level", level: "Queue" } },
    calcs: [{ of: "eingang", fn: "pctOfTotal" }],
    rowFilters: [{ target: "measure", measure: calcKey("eingang", "pctOfTotal"), op: "gte", value: 25 }],
  });
  const rCalcFilter = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, qCalcFilter, { today: FIXTURE_TODAY });
  eq(
    "v2.edge.calc_column_row_filter",
    rCalcFilter.rows.map((row) => [row.keys[0], row.values[0]]),
    [
      ["VPS", 3],
      ["Web", 2],
      ["Billing", 2],
    ],
  );
}

// ── 6. N-level cubeTable, CSV & MeasureFormat (15b-3) ────────────────────────

console.log("\n6. N-stufige Tabelle, CSV & Zellformatierung (15b-3)");

// 6a: Measures NOT last on columns ([Measures, Prioritaet]) + totalColumn
{
  const q = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["eingang", "geschlossen"],
    rows: [{ dim: "Queue" }],
    columns: [{ dim: MEASURES_DIM }, { dim: "Prioritaet" }],
    totals: { rows: true, columns: true },
    dimensions: {
      Queue: { mode: "level", level: "Queue" },
      Prioritaet: { mode: "level", level: "Prioritaet" },
    },
  });
  const r = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, q, { today: FIXTURE_TODAY });
  const t = cubeTable(r);
  eq(
    "v2.table.measures_outer_with_total_column",
    {
      headRows: t.head.length,
      columnLevels: t.columnLevels,
      gridError: gridError(t),
      banner: t.head[0]?.find((c) => c.kind === "columnField")?.text ?? "",
      totalHead: t.head[0]?.find((c) => c.kind === "total")
        ? [t.head[0].find((c) => c.kind === "total")?.colSpan, t.head[0].find((c) => c.kind === "total")?.rowSpan]
        : null,
      row1: t.head[1]?.map((c) => [c.text, c.colSpan]) ?? [],
      row2: t.head[2]?.map((c) => c.text) ?? [],
      footCells: t.foot?.cells ?? null,
    },
    {
      headRows: 3,
      columnLevels: 2,
      gridError: null,
      banner: "Measures · Priorität",
      totalHead: [2, 2],
      row1: [
        ["Eingang", 3],
        ["Geschlossen", 3],
      ],
      row2: ["Kritisch", "Hoch", "Normal", "Kritisch", "Hoch", "Normal", "Eingang", "Geschlossen"],
      footCells: [3, 2, 3, 3, 2, 1, 8, 6],
    },
  );
}

// 6b: Measures on rows + Time(Monat) on columns + totalColumn (per-row unit/decimals)
{
  const q = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["eingang", "schliessquote"],
    rows: [{ dim: MEASURES_DIM }],
    columns: [{ dim: TIME_DIM_KEY }],
    dimensions: { Time: { hierarchy: "default", mode: "level", level: "Monat" } },
    totals: { rows: false, columns: true },
  });
  const r = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, q, { today: FIXTURE_TODAY });
  const t = cubeTable(r);
  eq(
    "v2.table.measures_on_rows",
    {
      headRows: t.head.length,
      columnLevels: t.columnLevels,
      gridError: gridError(t),
      above: above(t),
      rowUnits: t.body.map((b) => [b.heads[0]?.text, b.unit ?? null, b.decimals ?? null, b.cells]),
      hasFoot: Boolean(t.foot),
    },
    {
      headRows: 2,
      columnLevels: 1,
      gridError: null,
      above: [["Monat", "Dez 2025"], ["Monat", "Jan 2026"], ["Monat", "Feb 2026"], ["Total"]],
      rowUnits: [
        ["Eingang", null, 0, [1, 4, 3, 8]],
        ["Schließquote", "%", 1, [100, 75, 66.7, 75]],
      ],
      hasFoot: false,
    },
  );
}

// 6c: Measures on pages + Prioritaet on columns + totalColumn
{
  const q = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["loesung_avg"],
    rows: [{ dim: "Queue" }],
    columns: [{ dim: "Prioritaet" }],
    pages: [MEASURES_DIM],
    dimensions: {
      Queue: { mode: "level", level: "Queue" },
      Prioritaet: { mode: "level", level: "Prioritaet" },
      Measures: { mode: "all", page: { members: [{ t: "m", k: "loesung_avg" }] } },
    },
    totals: { rows: true, columns: true },
  });
  const r = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, q, { today: FIXTURE_TODAY });
  const t = cubeTable(r);
  eq(
    "v2.table.measures_on_pages",
    {
      headRows: t.head.length,
      gridError: gridError(t),
      above: above(t),
      footCells: t.foot?.cells ?? null,
    },
    {
      headRows: 2,
      gridError: null,
      above: [["Priorität", "Kritisch"], ["Priorität", "Hoch"], ["Priorität", "Normal"], ["Total"]],
      footCells: [16, 30, 12, 20],
    },
  );
}

// 6d: Hierarchy depths, dim/path/expandable/expanded metadata & CSV indentation
{
  const q = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["eingang"],
    rows: [{ dim: TIME_DIM_KEY }],
    columns: [{ dim: MEASURES_DIM }],
    dimensions: {
      Time: {
        hierarchy: "default",
        mode: "all",
        expanded: [ALL_MEMBER_KEY, "Jahr:2026"],
      },
    },
  });
  const r = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, q, { today: FIXTURE_TODAY });
  const t = cubeTable(r);
  const csvBody = resultCsv(r).trim().split("\r\n").slice(1, 5);
  eq(
    "v2.table.hierarchy_metadata_and_csv_indent",
    {
      gridError: gridError(t),
      heads: t.body.map((b) => [
        b.heads[0]?.dim ?? null,
        b.heads[0]?.text ?? "",
        b.heads[0]?.depth ?? -1,
        b.heads[0]?.path ?? "",
        b.heads[0]?.expandable ?? false,
        b.heads[0]?.expanded ?? false,
      ]),
      csvBody,
    },
    {
      gridError: null,
      heads: [
        ["Time", "All Time", 0, "__ALL__", true, true],
        ["Time", "2025", 1, "Jahr:2025", true, false],
        ["Time", "2026", 1, "Jahr:2026", true, true],
        ["Time", "Q1 2026", 2, "Jahr:2026/Quartal:Q1 2026", true, false],
      ],
      csvBody: ["All Time;8", "  2025;1", "  2026;7", "    Q1 2026;7"],
    },
  );
}

// 6e: "All others" row & cellFormats (`exact`, `topBottom`) in cubeTable
{
  const q = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["eingang"],
    rows: [{ dim: "Queue" }],
    columns: [{ dim: MEASURES_DIM }],
    dimensions: { Queue: { mode: "level", level: "Queue" } },
    top: { measure: "eingang", n: 2, dir: "top", others: true },
    cellFormats: [
      {
        measure: "eingang",
        rules: [
          { kind: "exact", value: 3, tone: "good" },
          { kind: "topBottom", dir: "bottom", n: 1, tone: "warn" },
        ],
      },
    ],
  });
  const r = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, q, { today: FIXTURE_TODAY });
  const t = cubeTable(r);
  eq(
    "v2.table.all_others_and_cell_formats",
    {
      gridError: gridError(t),
      rows: t.body.map((b) => [b.heads[0]?.text, b.cells[0], Boolean(b.isOthers), b.formats?.[0]?.tone ?? null]),
    },
    {
      gridError: null,
      rows: [
        ["VPS", 3, false, "good"],
        ["Web", 2, false, "warn"],
        ["All others", 3, true, "good"],
      ],
    },
  );
}

// 6f: MeasureFormat (`durationHm`, `date`) forwarding & `formatCellValue`
{
  const q = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["calc_hm", "calc_epoch"],
    rows: [{ dim: "Queue" }],
    columns: [{ dim: MEASURES_DIM }],
    dimensions: { Queue: { mode: "level", level: "Queue" } },
    calculated: [
      { key: "calc_hm", label: "Viertelzeit", expr: "loesung_avg / 4", format: { kind: "durationHm" } },
      { key: "calc_epoch", label: "Stichtag", expr: "20499", format: { kind: "date" } },
    ],
  });
  const r = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, q, { today: FIXTURE_TODAY });
  const vpsRow = r.rows.find((row) => row.keys[0] === "VPS");
  eq(
    "v2.format.measure_format_durationHm_and_date",
    {
      colFormats: r.columnMeta.map((c) => c.format ?? null),
      vpsHm: formatCellValue(vpsRow?.values[0] ?? null, { format: r.columnMeta[0]?.format }),
      vpsDate: formatCellValue(vpsRow?.values[1] ?? null, { format: r.columnMeta[1]?.format }),
      nullFmt: formatCellValue(null, { format: "durationHm" }),
      negHm: formatCellValue(-1.25, { format: "durationHm" }),
    },
    {
      colFormats: ["durationHm", "date"],
      vpsHm: "3h 45m",
      vpsDate: "15.02.2026",
      nullFmt: "–",
      negHm: "-1h 15m",
    },
  );
}

// ── 7. Drill-through on v2 (15b-3) ───────────────────────────────────────────

console.log("\n7. Drill-through auf v2 (15b-3)");

// 7a: Multi-dim rows (Queue x assignee) + multi-dim columns (Team x Prioritaet)
{
  const q = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["eingang"],
    rows: [{ dim: "Queue" }, { dim: "assignee" }],
    columns: [{ dim: "Team" }, { dim: "Prioritaet" }, { dim: MEASURES_DIM }],
    dimensions: {
      Queue: { mode: "level", level: "Queue" },
      assignee: { mode: "level", level: "assignee" },
      Team: { mode: "level", level: "Team" },
      Prioritaet: { mode: "level", level: "Prioritaet" },
    },
  });
  const r = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, q, { today: FIXTURE_TODAY });
  const ci = r.columnMeta.findIndex((c) => c.coord?.[0] === "tech" && c.coord?.[1] === "Kritisch");
  const engineVal = r.rows.find((row) => row.keys[0] === "VPS" && row.keys[1] === "User A")?.values[ci] ?? null;
  const dt = drillThroughRows(
    FIXTURE_DEF,
    FIXTURE_ROWS,
    q,
    {
      rows: [
        { dim: "Queue", member: "VPS" },
        { dim: "assignee", member: "User A" },
      ],
      columns: [
        { dim: "Team", member: "tech" },
        { dim: "Prioritaet", member: "Kritisch" },
      ],
      measure: "eingang",
    },
    undefined,
    100,
    FIXTURE_CUBE,
    { today: FIXTURE_TODAY },
  );
  eq(
    "v2.drillthrough.multi_dim_rows_and_columns",
    { engineVal, ok: dt.ok, totalRows: dt.ok ? dt.result.totalRows : -1 },
    { engineVal: 1, ok: true, totalRows: 1 },
  );
}

// 7b: timeFilter (exact & relative)
{
  const qExact = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["eingang"],
    rows: [{ dim: "Queue" }],
    dimensions: {
      Queue: { mode: "level", level: "Queue" },
      Time: {
        mode: "all",
        timeFilter: { from: { kind: "exact", day: "2026-01-01" }, to: { kind: "exact", day: "2026-01-31" } },
      },
    },
  });
  const rExact = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, qExact, { today: FIXTURE_TODAY });
  const webVal = rExact.rows.find((row) => row.keys[0] === "Web")?.values[0] ?? null;
  const dtExact = drillThroughRows(
    FIXTURE_DEF,
    FIXTURE_ROWS,
    qExact,
    { rows: [{ dim: "Queue", member: "Web" }], measure: "eingang" },
    undefined,
    100,
    FIXTURE_CUBE,
    { today: FIXTURE_TODAY },
  );

  const qRel = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["eingang"],
    rows: [],
    dimensions: {
      Time: {
        mode: "all",
        timeFilter: {
          from: { kind: "relative", offset: -30, unit: "day" },
          to: { kind: "relative", offset: 0, unit: "day" },
        },
      },
    },
  });
  const rRel = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, qRel, { today: FIXTURE_TODAY });
  const relVal = rRel.rows[0]?.values[0] ?? null;
  const dtRel = drillThroughRows(
    FIXTURE_DEF,
    FIXTURE_ROWS,
    qRel,
    { measure: "eingang" },
    undefined,
    100,
    FIXTURE_CUBE,
    { today: FIXTURE_TODAY },
  );
  eq(
    "v2.drillthrough.timeFilter_exact_and_relative",
    {
      exactEngine: webVal,
      exactDt: dtExact.ok ? dtExact.result.totalRows : -1,
      relEngine: relVal,
      relDt: dtRel.ok ? dtRel.result.totalRows : -1,
    },
    { exactEngine: 2, exactDt: 2, relEngine: 5, relDt: 5 },
  );
}

// 7c: (none) cell & relative time member cell
{
  const qNone = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["eingang"],
    rows: [{ dim: "assignee" }],
    dimensions: { assignee: { mode: "level", level: "assignee" } },
  });
  const rNone = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, qNone, { today: FIXTURE_TODAY });
  const noneVal = rNone.rows.find((row) => row.keys[0] === NONE_MEMBER_KEY)?.values[0] ?? null;
  const dtNone = drillThroughRows(
    FIXTURE_DEF,
    FIXTURE_ROWS,
    qNone,
    { rows: [{ dim: "assignee", member: NONE_MEMBER_KEY }], measure: "eingang" },
    undefined,
    100,
    FIXTURE_CUBE,
    { today: FIXTURE_TODAY },
  );

  const qRelMember = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["eingang"],
    rows: [{ dim: TIME_DIM_KEY }],
    dimensions: { Time: { mode: "members", members: [{ t: "rel", id: "last_30_days" }] } },
  });
  const rRelMember = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, qRelMember, { today: FIXTURE_TODAY });
  const relMemberVal = rRelMember.rows[0]?.values[0] ?? null;
  const dtRelMember = drillThroughRows(
    FIXTURE_DEF,
    FIXTURE_ROWS,
    qRelMember,
    { rows: [{ dim: TIME_DIM_KEY, member: "rel:last_30_days" }], measure: "eingang" },
    undefined,
    100,
    FIXTURE_CUBE,
    { today: FIXTURE_TODAY },
  );
  eq(
    "v2.drillthrough.none_and_relative_time_member",
    {
      noneEngine: noneVal,
      noneDt: dtNone.ok ? dtNone.result.totalRows : -1,
      relEngine: relMemberVal,
      relDt: dtRelMember.ok ? dtRelMember.result.totalRows : -1,
    },
    { noneEngine: 2, noneDt: 2, relEngine: 5, relDt: 5 },
  );
}

// 7d: Measures on rows & Measures on pages & distinctCount
{
  const qOnRows = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["eingang", "geschlossen"],
    rows: [{ dim: MEASURES_DIM }],
    columns: [{ dim: TIME_DIM_KEY }],
    dimensions: { Time: { hierarchy: "default", mode: "level", level: "Monat" } },
  });
  const rOnRows = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, qOnRows, { today: FIXTURE_TODAY });
  const janIdx = rOnRows.columnMeta.findIndex((c) => c.member === "Jan 2026");
  const engineOnRows = rOnRows.rows.find((row) => row.keys[0] === "geschlossen")?.values[janIdx] ?? null;
  const dtOnRows = drillThroughRows(
    FIXTURE_DEF,
    FIXTURE_ROWS,
    qOnRows,
    {
      rows: [{ dim: MEASURES_DIM, member: "geschlossen" }],
      columns: [{ dim: TIME_DIM_KEY, member: "Jan 2026" }],
    },
    undefined,
    100,
    FIXTURE_CUBE,
    { today: FIXTURE_TODAY },
  );

  const qOnPages = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["eingang"],
    rows: [{ dim: "Queue" }],
    columns: [{ dim: "Prioritaet" }],
    pages: [MEASURES_DIM],
    dimensions: {
      Queue: { mode: "level", level: "Queue" },
      Prioritaet: { mode: "level", level: "Prioritaet" },
      Measures: { mode: "all", page: { members: [{ t: "m", k: "eingang" }] } },
    },
  });
  const rOnPages = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, qOnPages, { today: FIXTURE_TODAY });
  const hochIdx = rOnPages.columnMeta.findIndex((c) => c.member === "Hoch");
  const engineOnPages = rOnPages.rows.find((row) => row.keys[0] === "Billing")?.values[hochIdx] ?? null;
  const dtOnPages = drillThroughRows(
    FIXTURE_DEF,
    FIXTURE_ROWS,
    qOnPages,
    {
      rows: [{ dim: "Queue", member: "Billing" }],
      columns: [{ dim: "Prioritaet", member: "Hoch" }],
    },
    undefined,
    100,
    FIXTURE_CUBE,
    { today: FIXTURE_TODAY },
  );

  const qDist = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["bearbeiter_distinct"],
    rows: [{ dim: "Queue" }],
    dimensions: { Queue: { mode: "level", level: "Queue" } },
  });
  const dtDist = drillThroughRows(
    FIXTURE_DEF,
    FIXTURE_ROWS,
    qDist,
    { rows: [{ dim: "Queue", member: "VPS" }], measure: "bearbeiter_distinct" },
    undefined,
    100,
    FIXTURE_CUBE,
    { today: FIXTURE_TODAY },
  );
  eq(
    "v2.drillthrough.measures_axes_and_distinctCount",
    {
      onRowsEngine: engineOnRows,
      onRowsDt: dtOnRows.ok ? dtOnRows.result.totalRows : -1,
      onPagesEngine: engineOnPages,
      onPagesDt: dtOnPages.ok ? dtOnPages.result.totalRows : -1,
      distinctContributingRows: dtDist.ok ? dtDist.result.totalRows : -1,
    },
    { onRowsEngine: 3, onRowsDt: 3, onPagesEngine: 1, onPagesDt: 1, distinctContributingRows: 2 },
  );
}

// 7e: cubeScope enforcement & ignore-column exclusion
{
  const defWithIgnore: CubeDefinition = cubeDefinitionSchema.parse({
    ...FIXTURE_DEF,
    columns: [...FIXTURE_DEF.columns, { column: "secret_note", role: "ignore" }],
  });
  const rowsWithSecret: SourceRow[] = FIXTURE_ROWS.map((r, i) => ({ ...r, secret_note: `CONFIDENTIAL-${i}` }));
  const qScope = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["eingang"],
    rows: [{ dim: "Queue" }],
    dimensions: { Queue: { mode: "level", level: "Queue" } },
  });
  const dtOtherTeam = drillThroughRows(
    defWithIgnore,
    rowsWithSecret,
    qScope,
    { rows: [{ dim: "Queue", member: "VPS" }], measure: "eingang" },
    ["basic"],
    100,
    FIXTURE_CUBE,
    { today: FIXTURE_TODAY },
  );
  const dtOwnTeam = drillThroughRows(
    defWithIgnore,
    rowsWithSecret,
    qScope,
    { rows: [{ dim: "Queue", member: "Billing" }], measure: "eingang" },
    ["basic"],
    100,
    FIXTURE_CUBE,
    { today: FIXTURE_TODAY },
  );
  eq(
    "v2.drillthrough.scope_and_no_ignore_columns",
    {
      otherTeamRows: dtOtherTeam.ok ? dtOtherTeam.result.totalRows : -1,
      ownTeamRows: dtOwnTeam.ok ? dtOwnTeam.result.totalRows : -1,
      noIgnoreCol: dtOwnTeam.ok ? dtOwnTeam.result.columns.every((c) => c.key !== "secret_note") : false,
      noIgnoreData: dtOwnTeam.ok ? dtOwnTeam.result.rows.every((r) => !("secret_note" in r)) : false,
    },
    { otherTeamRows: 0, ownTeamRows: 2, noIgnoreCol: true, noIgnoreData: true },
  );
}

// ── 8. Hierarchy navigation on v2 (15b-3) ────────────────────────────────────

console.log("\n8. Hierarchie-Navigation auf v2 (15b-3)");

{
  eq(
    "v2.hierarchy.drillLevelsV2",
    {
      defaultLevels: drillLevelsV2(FIXTURE_CUBE, TIME_DIM_KEY, "default").map((l) => l.key),
      weeklyLevels: drillLevelsV2(FIXTURE_CUBE, TIME_DIM_KEY, "weekly").map((l) => l.key),
    },
    {
      defaultLevels: ["Jahr", "Quartal", "Monat", "Tag"],
      weeklyLevels: ["IsoJahr", "IsoWoche", "Tag"],
    },
  );

  // In-place toggleExpand + cascading collapse of child paths
  const baseTime = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["eingang"],
    rows: [{ dim: TIME_DIM_KEY }],
    dimensions: { Time: { hierarchy: "default", mode: "all" } },
  });
  const exp1 = toggleExpand(FIXTURE_CUBE, baseTime, TIME_DIM_KEY, ALL_MEMBER_KEY);
  const exp2 = exp1.ok ? toggleExpand(FIXTURE_CUBE, exp1.query, TIME_DIM_KEY, "Jahr:2026") : exp1;
  const exp3 = exp2.ok ? toggleExpand(FIXTURE_CUBE, exp2.query, TIME_DIM_KEY, "Jahr:2026/Quartal:Q1 2026") : exp2;
  const col2026 = exp3.ok ? toggleExpand(FIXTURE_CUBE, exp3.query, TIME_DIM_KEY, "Jahr:2026") : exp3;
  const rAfterCol = col2026.ok ? executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, col2026.query, { today: FIXTURE_TODAY }) : null;
  eq(
    "v2.hierarchy.toggleExpand_and_cascade_collapse",
    {
      expandedAfter3: exp3.ok ? (exp3.query.dimensions.Time?.expanded ?? []) : [],
      expandedAfterCol2026: col2026.ok ? (col2026.query.dimensions.Time?.expanded ?? []) : [],
      rowsAfterCol: rAfterCol?.rows.map((row) => [row.label, row.values[0]]) ?? [],
    },
    {
      expandedAfter3: [ALL_MEMBER_KEY, "Jahr:2026", "Jahr:2026/Quartal:Q1 2026"],
      expandedAfterCol2026: [ALL_MEMBER_KEY],
      rowsAfterCol: [
        ["All Time", 8],
        ["2025", 1],
        ["2026", 7],
      ],
    },
  );

  // drillIntoLevel ("Drill all selected members into a level")
  const selected2026 = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["eingang"],
    rows: [{ dim: TIME_DIM_KEY }],
    dimensions: { Time: { hierarchy: "default", mode: "members", members: [{ t: "m", k: "2026", l: "Jahr" }] } },
  });
  const drilled = drillIntoLevel(FIXTURE_CUBE, selected2026, TIME_DIM_KEY, "Monat");
  const rDrilled = drilled.ok ? executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, drilled.query, { today: FIXTURE_TODAY }) : null;
  eq(
    "v2.hierarchy.drillIntoLevel",
    {
      drilledLevel: drilled.ok ? (drilled.query.dimensions.Time?.drilledLevel ?? null) : null,
      rows: rDrilled?.rows.map((row) => [row.label, row.values[0]]) ?? [],
    },
    {
      drilledLevel: "Monat",
      rows: [
        ["Jan 2026", 4],
        ["Feb 2026", 3],
      ],
    },
  );

  // drillDown & drillUp on v2
  const yearLevel = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["eingang"],
    rows: [{ dim: TIME_DIM_KEY }],
    dimensions: { Time: { hierarchy: "default", mode: "level", level: "Jahr" } },
  });
  const dd = drillDown(FIXTURE_CUBE, yearLevel, "rows", TIME_DIM_KEY, "2026");
  const rDd = dd.ok ? executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, dd.query, { today: FIXTURE_TODAY }) : null;
  const du1 = dd.ok ? drillUp(FIXTURE_CUBE, dd.query, "rows", TIME_DIM_KEY) : dd;
  const du2 = du1.ok ? drillUp(FIXTURE_CUBE, du1.query, "rows", TIME_DIM_KEY) : du1;
  const du3 = du2.ok ? drillUp(FIXTURE_CUBE, du2.query, "rows", TIME_DIM_KEY) : du2;
  eq(
    "v2.hierarchy.drillDown_and_drillUp",
    {
      ddRows: rDd?.rows.map((row) => [row.label, row.values[0]]) ?? [],
      du1Level: du1.ok ? (du1.query.dimensions.Time?.level ?? null) : null,
      du2Mode: du2.ok ? (du2.query.dimensions.Time?.mode ?? null) : null,
      du3Refused: !du3.ok,
    },
    {
      ddRows: [["Q1 2026", 7]],
      du1Level: "Jahr",
      du2Mode: "all",
      du3Refused: true,
    },
  );

  // drillAcross on v2 (preserves Measures on columns, pins Queue=VPS on pages)
  const qQueue = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["eingang"],
    rows: [{ dim: "Queue" }],
    columns: [{ dim: MEASURES_DIM }],
    dimensions: { Queue: { mode: "level", level: "Queue" } },
  });
  const da = drillAcross(FIXTURE_CUBE, qQueue, "rows", "Queue", "VPS", "Prioritaet");
  const rDa = da.ok ? executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, da.query, { today: FIXTURE_TODAY }) : null;
  eq(
    "v2.hierarchy.drillAcross_preserves_measures",
    {
      ok: da.ok,
      rowsDim: da.ok ? da.query.rows.map((e) => e.dim) : [],
      colsDim: da.ok ? da.query.columns.map((e) => e.dim) : [],
      pages: da.ok ? (da.query.pages ?? []) : [],
      resultRows: rDa?.rows.map((row) => [row.keys[0], row.values[0]]) ?? [],
      total: rDa?.totals[0] ?? null,
    },
    {
      ok: true,
      rowsDim: ["Prioritaet"],
      colsDim: [MEASURES_DIM],
      pages: ["Queue"],
      resultRows: [
        ["Kritisch", 1],
        ["Hoch", 1],
        ["Normal", 1],
      ],
      total: 3,
    },
  );

  // expandAll / collapseAll
  const ea = expandAll(FIXTURE_CUBE, baseTime, TIME_DIM_KEY);
  const ca = ea.ok ? collapseAll(FIXTURE_CUBE, ea.query, TIME_DIM_KEY) : ea;
  eq(
    "v2.hierarchy.expandAll_and_collapseAll",
    {
      expandAllSet: ea.ok ? ea.query.dimensions.Time?.expandAll === true : false,
      collapsedClean: ca.ok ? ca.query.dimensions.Time?.expandAll === undefined && ca.query.dimensions.Time?.expanded === undefined : false,
    },
    { expandAllSet: true, collapsedClean: true },
  );
}

// ── 9. Interfaces & Audit-Gap Engine Checks (15b-3) ──────────────────────────

console.log("\n9. Schnittstellen & Audit-Luecken (15b-3)");

// 9a: api.ts logical dimensions, level counts, All member, relative time presets
{
  const meta = cubeMetadata(FIXTURE_CUBE);
  const dimsInfo = logicalDimensionsInfo(FIXTURE_CUBE);
  const memInfo = buildLogicalDimensionMembers(FIXTURE_CUBE, FIXTURE_INDEX);
  const timeInfo = memInfo.find((d) => d.key === TIME_DIM_KEY);
  const assigneeInfo = memInfo.find((d) => d.key === "assignee");
  const queueInfo = memInfo.find((d) => d.key === "Queue");
  eq(
    "v2.api.logical_dimensions_and_members",
    {
      metaHasLogical: (meta.logicalDimensions?.length ?? 0) === dimsInfo.length && dimsInfo.length === 5,
      metaRelCount: meta.relativeTimePresets?.length ?? 0,
      timeAllLabel: timeInfo?.hierarchies[0]?.allMemberLabel ?? "",
      timeRelCount: timeInfo?.relativeMembers?.length ?? 0,
      queueCount: queueInfo?.hierarchies[0]?.levels[0]?.memberCount ?? 0,
      assigneeCount: assigneeInfo?.hierarchies[0]?.levels[0]?.memberCount ?? 0,
      assigneeHasNone: assigneeInfo?.hierarchies[0]?.levels[0]?.hasNone ?? false,
    },
    {
      metaHasLogical: true,
      metaRelCount: 14,
      timeAllLabel: "All Time",
      timeRelCount: 14,
      queueCount: 4,
      assigneeCount: 5,
      assigneeHasNone: true,
    },
  );
}

// 9b: guard.ts `queryCubeErrors` accepts valid v2 & rejects invalid v2
{
  const validSpec = querySpec(
    cubeQueryV2Schema.parse({
      v: 2,
      measures: ["offene"],
      rows: [{ dim: "Queue" }],
      columns: [{ dim: MEASURES_DIM }],
      dimensions: { Queue: { mode: "level", level: "Queue" } },
    }),
  );
  const badSpec = querySpec(
    cubeQueryV2Schema.parse({
      v: 2,
      measures: ["gibt_es_nicht"],
      rows: [{ dim: "Queue" }],
    }),
  );
  const errOk = queryCubeErrors(`<QueryCube cube="tickets" spec='${validSpec}' />`);
  const errBad = queryCubeErrors(`<QueryCube cube="tickets" spec='${badSpec}' />`);
  eq(
    "v2.guard.queryCubeErrors_v2",
    {
      validOk: errOk === null,
      invalidRejected: errBad !== null && errBad.includes("Unbekanntes Measure"),
    },
    { validOk: true, invalidRejected: true },
  );
}

// 9c: prompt.ts describes v2 schema, logical dims, relative time & tuple()
{
  const prompt = buildSystemPrompt([FIXTURE_CUBE]);
  eq(
    "v2.ai.prompt_includes_v2_capabilities",
    {
      hasV2: prompt.includes('"v": 2'),
      hasRelative: prompt.includes('"rel"'),
      hasTuple: prompt.includes("tuple("),
      hasTimeFilter: prompt.includes("timeFilter"),
      hasLogicalTime: prompt.includes("weekly"),
    },
    { hasV2: true, hasRelative: true, hasTuple: true, hasTimeFilter: true, hasLogicalTime: true },
  );
}

// 9d: Audit gaps – weekly executeQuery, expandAll, distinctCount, monthAgo/yearAgo, hideEmpty.columns, multi-dim colCoord
{
  const qWeekly = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["eingang"],
    rows: [{ dim: TIME_DIM_KEY }],
    dimensions: { Time: { hierarchy: "weekly", mode: "level", level: "IsoWoche" } },
  });
  const rWeekly = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, qWeekly, { today: FIXTURE_TODAY });

  const qExpAll = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["eingang"],
    rows: [{ dim: TIME_DIM_KEY }],
    dimensions: { Time: { hierarchy: "default", mode: "all", expandAll: true } },
  });
  const rExpAll = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, qExpAll, { today: FIXTURE_TODAY });

  const qDist = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["bearbeiter_distinct"],
    rows: [{ dim: "Team" }],
    dimensions: { Team: { mode: "level", level: "Team" } },
  });
  const rDist = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, qDist, { today: FIXTURE_TODAY });

  const qAgo = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["eingang"],
    rows: [{ dim: TIME_DIM_KEY }],
    dimensions: { Time: { hierarchy: "default", mode: "level", level: "Monat" } },
    calcs: [
      { of: "eingang", fn: "monthAgo" },
      { of: "eingang", fn: "monthAgoChange" },
      { of: "eingang", fn: "monthAgoChangePct" },
      { of: "eingang", fn: "yearAgo" },
    ],
  });
  const rAgo = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, qAgo, { today: FIXTURE_TODAY });

  const qHideCols = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["calc_open_nz"],
    rows: [{ dim: "Prioritaet" }],
    columns: [{ dim: "Queue" }, { dim: MEASURES_DIM }],
    hideEmpty: { columns: true },
    dimensions: {
      Prioritaet: { mode: "level", level: "Prioritaet" },
      Queue: { mode: "level", level: "Queue" },
    },
    calculated: [{ key: "calc_open_nz", label: "Offen NZ", expr: "nonzero(eingang - geschlossen)", decimals: 0 }],
  });
  const rHideCols = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, qHideCols, { today: FIXTURE_TODAY });

  const qColCoord = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["eingang"],
    rows: [{ dim: "Queue" }],
    columns: [{ dim: "Team" }, { dim: "Prioritaet" }, { dim: MEASURES_DIM }],
    dimensions: {
      Queue: { mode: "level", level: "Queue" },
      Team: { mode: "level", level: "Team" },
      Prioritaet: { mode: "level", level: "Prioritaet" },
    },
    rowFilters: [{ target: "measure", measure: "eingang", colCoord: ["tech", "Kritisch"], op: "gte", value: 1 }],
  });
  const rColCoord = executeQuery(FIXTURE_CUBE, FIXTURE_INDEX, qColCoord, { today: FIXTURE_TODAY });

  eq(
    "v2.audit_gaps.weekly_expandAll_distinct_ago_hideCols_colCoord",
    {
      weekly: Object.fromEntries(rWeekly.rows.map((row) => [row.keys[0] ?? "", row.values[0]])),
      weeklyTotal: rWeekly.totals[0],
      expAllTotal: rExpAll.totals[0],
      expAllHasDeepTag: rExpAll.rows.some((row) => (row.depths?.[0] ?? 0) === 4),
      distinctByTeam: Object.fromEntries(rDist.rows.map((row) => [row.keys[0] ?? "", row.values[0]])),
      distinctTotal: rDist.totals[0],
      agoRows: Object.fromEntries(rAgo.rows.map((row) => [row.keys[0] ?? "", row.values])),
      hideColsMembers: rHideCols.columnMeta.map((c) => c.member),
      colCoordFilteredQueues: rColCoord.rows.map((row) => row.keys[0]),
    },
    {
      weekly: {
        "2026-W01": 1,
        "2026-W02": 1,
        "2026-W03": 1,
        "2026-W04": 2,
        "2026-W06": 2,
        "2026-W07": 1,
      },
      weeklyTotal: 8,
      expAllTotal: 8,
      expAllHasDeepTag: true,
      distinctByTeam: { tech: 2, basic: 2 },
      distinctTotal: 4,
      agoRows: {
        "Dez 2025": [1, null, null, null, null],
        "Jan 2026": [4, 1, 3, 300, null],
        "Feb 2026": [3, 4, -1, -25, null],
      },
      hideColsMembers: ["VPS", "Web"],
      colCoordFilteredQueues: ["VPS", "Web"],
    },
  );
}

// ── Summary ──────────────────────────────────────────────────────────────────

console.log(`\naktiv: ${activeCount}, offen: ${openCount}${failedCount ? `, fehlgeschlagen: ${failedCount}` : ""}`);
process.exit(failedCount ? 1 : 0);
