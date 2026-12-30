/**
 * ClickHouse OLAP Phase 2 Verification Suite (`npm run phase2:check`):
 *
 * Tests long-range multi-year time comparisons (2021–2026) and full Phase 2 OLAP
 * context functions + calculated members on ClickHouse:
 *   1. Long-range relative presets (`last_24_months`, `last_3_years`, `last_5_years`, `ytd`, `prev_year_ytd`)
 *      and `expandDateBoundsForShifts` / `parentTimeMemberKey`
 *   2. Multi-year `shift` offsets (`-1Y`, `-2Y`, `-5Y`, `-18M`, `-730d`) + `prevPeriod`
 *   3. Time-filtered visible windows (`2026-01-01..2026-12-31`) comparing against historical years
 *      (2025, 2024, 2021) via `shift:base` expanded-window auxiliary SQL + `yearAgo`/`monthAgo` columns
 *   4. `cumulative`, `movingAvg` (incl. 12-month & 90-day rolling windows), `parent(expr, Time)`,
 *      `parent(expr, Queue)`, `tuple`, nested `tuple(shift(...))`
 *   5. Security invariant: `tuple(eingang, Team=ALL)` NEVER bypasses mandatory `cubeScope` team filter
 *   6. `calculatedMembers`: aggregate (`members: [...]`) & formula (`expr: "..."`) on rows, columns & pages
 *   7. Full end-to-end Memory-vs-ClickHouse parity (via deterministic in-process SQL evaluator AND
 *      against live ClickHouse whenever `CLICKHOUSE_URL` / `localhost:8123` is reachable)
 */
import assert from "node:assert/strict";
import { BUILTIN_DEFINITIONS } from "../src/lib/cube/builtin";
import { cubeFromDefinition, type SourceRow } from "../src/lib/cube/definition";
import { createMemoryExecutor, executeThroughSeam } from "../src/lib/cube/exec";
import {
  compileClickHousePlan,
  createClickHouseExecutor,
  createClickHouseGridReader,
  renderAuxQuery,
  renderMainQuery,
  type ClickHouseRow,
} from "../src/lib/cube/exec/clickhouse";
import { buildCubeIndex } from "../src/lib/cube/fact-index";
import { CUBE_LIMITS, prepareCubeQuery, type CubeQueryV2 } from "../src/lib/cube/query";
import { shapeResult, type CubeResult } from "../src/lib/cube/postprocess";
import { TIME_DIM_KEY } from "../src/lib/cube/schema";
import {
  expandDateBoundsForShifts,
  parentTimeLevel,
  parentTimeMemberKey,
  resolveRelativeTime,
  timeMemberAt,
  type TimeLevelKey,
} from "../src/lib/cube/time";
import { createClickHouseClient, createClickHouseRunner, type ClickHouseRunner } from "../src/lib/db/clickhouse";

const TODAY = "2026-06-15";

/** Generates a deterministic 6-year ticket dataset (2021–2026) for multi-year time comparisons. */
function buildMultiYearRows(): SourceRow[] {
  const rows: SourceRow[] = [];
  const teams = ["basic", "technical"] as const;
  const queues = ["VPS", "Rootserver"] as const;
  const prios = ["Kritisch", "Hoch", "Mittel"] as const;

  let seq = 1;
  for (let year = 2021; year <= 2026; year++) {
    const maxMonth = year === 2026 ? 6 : 12;
    for (let month = 1; month <= maxMonth; month++) {
      // Deterministic non-trivial count per (year, month): varies by year & month so YoY/2Y/5Y values are distinct!
      const count = 2 + ((year - 2020) * 3 + month) % 7;
      for (let k = 0; k < count; k++) {
        const day = String(Math.min(28, 3 + k * 3)).padStart(2, "0");
        const mm = String(month).padStart(2, "0");
        const eingangAm = `${year}-${mm}-${day}`;
        const geschlossenAm = k % 3 === 0 ? "" : eingangAm;
        rows.push({
          id: `MY-${seq}`,
          team: teams[(seq + year) % teams.length]!,
          eingang_am: eingangAm,
          geschlossen_am: geschlossenAm,
          wiedereroeffnet_am: "",
          queue: queues[(seq + month) % queues.length]!,
          kanal: seq % 2 === 0 ? "E-Mail" : "Portal",
          prioritaet: prios[seq % prios.length]!,
          kundenstatus: seq % 3 === 0 ? "VIP" : "Standard",
          bearbeiter: `Agent ${(seq % 4) + 1}`,
          erstantwort_stunden: String(1.5 + (seq % 5)),
          loesungszeit_stunden: String(4 + (seq % 10)),
        });
        seq++;
      }
    }
  }
  return rows;
}

/**
 * Deterministic in-process ClickHouse query evaluator for the multi-year `eingang` cube.
 * Evaluates rendered ClickHouse SQL plans directly over `SourceRow[]` to verify the entire
 * `compileClickHousePlan` -> `renderMainQuery`/`renderAuxQuery` -> `createClickHouseGridReader` -> `shapeResult`
 * pipeline even when Docker ClickHouse is stopped locally!
 */
function runPlanLocallyOnRows(
  rows: readonly SourceRow[],
  def: (typeof BUILTIN_DEFINITIONS)[number],
  cube: ReturnType<typeof cubeFromDefinition>,
  query: CubeQueryV2,
  teams: readonly string[] | null,
): CubeResult {
  const prep = prepareCubeQuery(cube, query);
  assert.ok(prep.ok, `prepareCubeQuery failed: ${prep.ok ? "" : prep.error}`);

  const plan = compileClickHousePlan(
    def,
    { id: "my-src", database: "analytics", table: "src_multiyear", mode: "mergeTree" },
    {
      cube: prep.prepared.cube,
      query: prep.prepared.query,
      calc: prep.prepared.calc,
      calcMembers: prep.prepared.calcMembers,
      teams,
      today: TODAY,
      budget: { maxTupleLookups: 50_000, maxCells: CUBE_LIMITS.v2.maxCells, maxRows: CUBE_LIMITS.v2.maxRows },
    },
  );

  // Unpivot events identically to ClickHouse `ARRAY JOIN _ch_events AS _ev`
  interface EventRow {
    row: SourceRow;
    evDate: string;
    evKind: string;
  }
  const events: EventRow[] = [];
  for (const r of rows) {
    if (r.eingang_am) events.push({ row: r, evDate: String(r.eingang_am), evKind: "eingang_am" });
    if (r.geschlossen_am) events.push({ row: r, evDate: String(r.geschlossen_am), evKind: "geschlossen_am" });
  }

  const paramMap = new Map<string, string | number | readonly string[]>();
  for (const p of plan.params) paramMap.set(p.name, p.value);

  const matchesClause = (ev: EventRow, clause: string): boolean => {
    const trimmed = clause.trim();
    if (trimmed === "1 = 0") return false;
    if (trimmed.startsWith("(") && trimmed.endsWith(")") && trimmed.includes(" OR ")) {
      // Split top-level OR inside (...)
      const inner = trimmed.slice(1, -1);
      return inner.split(" OR ").some((part) => matchesClause(ev, part));
    }
    if (trimmed.startsWith("(") && trimmed.endsWith(")") && trimmed.includes(" AND ")) {
      const inner = trimmed.slice(1, -1);
      return inner.split(" AND ").every((part) => matchesClause(ev, part));
    }
    // Date comparisons: `_ev.1 >= toDate32({pN:String})` / `_ev.1 <= toDate32({pN:String})`
    const gte = /^_ev\.1 >= toDate32\(\{(p\d+):String\}\)$/.exec(trimmed);
    if (gte) return ev.evDate >= String(paramMap.get(gte[1]!) ?? "");
    const lte = /^_ev\.1 <= toDate32\(\{(p\d+):String\}\)$/.exec(trimmed);
    if (lte) return ev.evDate <= String(paramMap.get(lte[1]!) ?? "");

    // Column IN / = matchers
    const colIn = /`([^`]+)`.* IN \{(p\d+):Array\(String\)\}$/.exec(trimmed);
    if (colIn) {
      const val = String(ev.row[colIn[1]!] ?? "").trim() || "__NONE__";
      const arr = paramMap.get(colIn[2]!) as readonly string[];
      return arr.includes(val);
    }
    const colEq = /`([^`]+)`.* = \{(p\d+):String\}$/.exec(trimmed);
    if (colEq) {
      const val = String(ev.row[colEq[1]!] ?? "").trim() || "__NONE__";
      return val === String(paramMap.get(colEq[2]!) ?? "");
    }
    throw new Error(`Unsupported test SQL clause in local runner: ${trimmed}`);
  };

  const evalDimVal = (ev: EventRow, d: (typeof plan.rowDims)[number]): { key: string; ord: number | string } => {
    if (d.isAllOnly) return { key: "__ALL__", ord: 0 };
    if (d.isTime) {
      const k = timeMemberAt(ev.evDate, d.level as TimeLevelKey);
      const ord = Number(ev.evDate.replace(/-/g, ""));
      return { key: k, ord };
    }
    const colName =
      d.dim === "Team"
        ? "team"
        : d.dim === "Queue"
          ? "queue"
          : d.dim === "Kanal"
            ? "kanal"
            : d.dim === "Prioritaet"
              ? "prioritaet"
              : d.level.toLowerCase();
    const key = String(ev.row[colName] ?? "").trim() || "__NONE__";
    return { key, ord: Number(ev.evDate.replace(/-/g, "")) };
  };

  const aggregateQuery = (
    rowDims: typeof plan.rowDims,
    colDims: typeof plan.colDims,
    whereClauses: readonly string[],
  ): ClickHouseRow[] => {
    const grouped = [...rowDims, ...colDims].filter((d) => !d.isAllOnly);
    const buckets = new Map<
      string,
      { keys: Record<string, string>; ords: Record<string, number | string>; evs: EventRow[] }
    >();

    for (const ev of events) {
      if (!whereClauses.every((c) => matchesClause(ev, c))) continue;
      const keys: Record<string, string> = {};
      const ords: Record<string, number | string> = {};
      const gKeyParts: string[] = [];
      for (const d of grouped) {
        if (d.tree) {
          for (const tl of d.tree.levels) {
            const k = d.isTime ? timeMemberAt(ev.evDate, tl.level as TimeLevelKey) : evalDimVal(ev, { ...d, level: tl.level }).key;
            const ord = Number(ev.evDate.replace(/-/g, ""));
            keys[tl.alias] = k;
            ords[tl.orderAlias] = ord;
            gKeyParts.push(k);
          }
        } else {
          const v = evalDimVal(ev, d);
          keys[d.alias] = v.key;
          ords[d.orderAlias] = v.ord;
          gKeyParts.push(v.key);
        }
      }
      const gKey = gKeyParts.join("\u0001");
      let b = buckets.get(gKey);
      if (!b) {
        b = { keys, ords, evs: [] };
        buckets.set(gKey, b);
      } else {
        for (const ordKey of Object.keys(ords)) {
          if (typeof ords[ordKey] === "number" && typeof b.ords[ordKey] === "number") {
            if ((ords[ordKey] as number) < (b.ords[ordKey] as number)) {
              b.ords[ordKey] = ords[ordKey]!;
            }
          }
        }
      }
      b.evs.push(ev);
    }

    const out: ClickHouseRow[] = [];
    for (const b of buckets.values()) {
      const rec: ClickHouseRow = { ...b.keys, ...b.ords };
      for (const bm of plan.baseMeasures) {
        if (bm.key === "eingang") {
          const c = b.evs.filter((e) => e.evKind === "eingang_am").length;
          rec[bm.alias] = c > 0 ? c : null;
        } else if (bm.key === "geschlossen") {
          const c = b.evs.filter((e) => e.evKind === "geschlossen_am").length;
          rec[bm.alias] = c > 0 ? c : null;
        }
      }
      out.push(rec);
    }
    return out;
  };

  // Validate SQL renders cleanly with zero interpolation errors
  renderMainQuery(plan);
  for (const aux of plan.auxQueries) renderAuxQuery(plan, aux);

  const mainRows = aggregateQuery(plan.rowDims, plan.colDims, plan.whereClauses);
  const auxResults = new Map<string, readonly ClickHouseRow[]>();
  for (const aux of plan.auxQueries) {
    auxResults.set(aux.id, aggregateQuery(aux.rowDims, aux.colDims, aux.whereClauses));
  }

  const reader = createClickHouseGridReader(
    plan,
    prep.prepared.cube,
    prep.prepared.query,
    prep.prepared.calc,
    mainRows,
    [],
    [],
    auxResults,
    prep.prepared.calcMembers,
  );
  return shapeResult(prep.prepared.cube, prep.prepared.query, reader, prep.prepared.calc);
}

function assertResultsMatch(label: string, actual: CubeResult, expected: CubeResult): void {
  assert.deepEqual(actual.columns, expected.columns, `${label}: columns mismatch`);
  assert.equal(actual.rows.length, expected.rows.length, `${label}: row count mismatch`);
  for (let i = 0; i < expected.rows.length; i++) {
    const ar = actual.rows[i]!;
    const er = expected.rows[i]!;
    assert.equal(ar.key, er.key, `${label}: row[${i}] key mismatch`);
    assert.deepEqual(ar.values, er.values, `${label}: row[${i}] (${er.key}) values mismatch`);
  }
  assert.deepEqual(actual.totals, expected.totals, `${label}: totals mismatch`);
}

async function runMemoryOracle(
  rows: readonly SourceRow[],
  def: (typeof BUILTIN_DEFINITIONS)[number],
  cube: ReturnType<typeof cubeFromDefinition>,
  query: CubeQueryV2,
  teams: readonly string[] | null,
): Promise<CubeResult> {
  const index = buildCubeIndex(def, [...rows], teams ?? undefined, cube);
  const memExec = createMemoryExecutor(index);
  const { result } = await executeThroughSeam(cube, query, memExec, { teams, today: TODAY });
  return result;
}

async function main(): Promise<void> {
  console.log("Running ClickHouse OLAP Phase 2 (Long-Range Time Comparisons & Context) suite...");

  // 1. Long-range relative time presets & shift/parent helpers
  assert.deepEqual(resolveRelativeTime("last_24_months", "2026-06-15"), {
    from: "2024-07-01",
    to: "2026-06-30",
    hierarchy: "default",
  });
  assert.deepEqual(resolveRelativeTime("last_3_years", "2026-06-15"), {
    from: "2024-01-01",
    to: "2026-12-31",
    hierarchy: "default",
  });
  assert.deepEqual(resolveRelativeTime("last_5_years", "2026-06-15"), {
    from: "2022-01-01",
    to: "2026-12-31",
    hierarchy: "default",
  });
  assert.deepEqual(resolveRelativeTime("ytd", "2026-06-15"), {
    from: "2026-01-01",
    to: "2026-06-15",
    hierarchy: "default",
  });
  assert.deepEqual(resolveRelativeTime("prev_year_ytd", "2026-06-15"), {
    from: "2025-01-01",
    to: "2025-06-15",
    hierarchy: "default",
  });
  assert.equal(parentTimeLevel("Monat", "default"), "Quartal");
  assert.equal(parentTimeLevel("Quartal", "default"), "Jahr");
  assert.equal(parentTimeLevel("Jahr", "default"), null);
  assert.deepEqual(parentTimeMemberKey("Monat", "default", "Feb 2026"), { level: "Quartal", key: "Q1 2026" });
  assert.deepEqual(parentTimeMemberKey("Tag", "weekly", "30. Dez. 2025"), { level: "IsoWoche", key: "2026-W01" });
  const expanded = expandDateBoundsForShifts(
    { from: "2026-01-01", to: "2026-06-30" },
    [{ unit: "Jahr", offset: -5 }],
    "Monat",
  );
  assert.equal(expanded.from, "2020-12-25");
  assert.equal(expanded.to, "2026-06-30");
  const expandedFwd = expandDateBoundsForShifts(
    { from: "2026-01-01", to: "2026-06-30" },
    [{ unit: "Jahr", offset: 1 }],
    "Monat",
  );
  assert.equal(expandedFwd.from, "2026-01-01");
  assert.equal(expandedFwd.to, "2027-07-07");
  console.log("  [OK] 1. Long-range relative presets, parentTimeMemberKey & shift bound expansion");

  const eingangDef = BUILTIN_DEFINITIONS.find((d) => d.id === "eingang")!;
  const eingangCube = cubeFromDefinition(eingangDef, undefined, { groupsAreHeadings: true });
  const multiYearRows = buildMultiYearRows();
  const m = (k: string) => ({ t: "m" as const, k });

  // 2. Multi-year filtered time comparison (2026 visible, comparing vs -1Y, -2Y, -5Y, -18M + yearAgo calcs!)
  const qMultiYearFiltered: CubeQueryV2 = {
    v: 2,
    measures: ["eingang", "calc_prev", "calc_yoy", "calc_2y", "calc_5y", "calc_18m", "calc_yoy_pct"],
    rows: [{ dim: TIME_DIM_KEY }],
    columns: [{ dim: "Measures" }],
    pages: [],
    dimensions: {
      [TIME_DIM_KEY]: {
        mode: "level",
        level: "Monat",
        timeFilter: {
          from: { kind: "exact", day: "2026-01-01" },
          to: { kind: "exact", day: "2026-06-30" },
        },
      },
      Measures: {
        mode: "members",
        members: [m("eingang"), m("calc_prev"), m("calc_yoy"), m("calc_2y"), m("calc_5y"), m("calc_18m"), m("calc_yoy_pct")],
      },
    },
    calculated: [
      { key: "calc_prev", label: "Prev Month", expr: "prevPeriod(eingang)" },
      { key: "calc_yoy", label: "Year Ago", expr: 'shift(eingang, "Jahr", -1)' },
      { key: "calc_2y", label: "2Y Ago", expr: 'shift(eingang, "Jahr", -2)' },
      { key: "calc_5y", label: "5Y Ago", expr: 'shift(eingang, "Jahr", -5)' },
      { key: "calc_18m", label: "18M Ago", expr: 'shift(eingang, "Monat", -18)' },
      {
        key: "calc_yoy_pct",
        label: "YoY %",
        expr: 'if(shift(eingang, "Jahr", -1) > 0, (eingang - shift(eingang, "Jahr", -1)) / shift(eingang, "Jahr", -1) * 100, 0)',
        unit: "%",
        decimals: 1,
      },
    ],
    calcs: [
      { of: "eingang", fn: "monthAgo" },
      { of: "eingang", fn: "yearAgo" },
      { of: "eingang", fn: "yearAgoChangePct" },
    ],
    totals: { rows: false },
  };
  const memMultiYear = await runMemoryOracle(multiYearRows, eingangDef, eingangCube, qMultiYearFiltered, null);
  const chMultiYear = runPlanLocallyOnRows(multiYearRows, eingangDef, eingangCube, qMultiYearFiltered, null);
  assert.equal(chMultiYear.rows.length, 6, "Only 6 months of 2026 should appear in visible chart");
  // Verify Jan 2026's -1Y, -2Y, -5Y, -18M, and Prev Month (Dez 2025!) are all NON-NULL!
  const jan2026 = chMultiYear.rows[0]!;
  assert.equal(jan2026.key, "Jan 2026");
  for (let ci = 0; ci < 9; ci++) {
    assert.notEqual(jan2026.values[ci], null, `Jan 2026 col[${ci}] (${chMultiYear.columns[ci]}) must not be null`);
  }
  assertResultsMatch("Multi-year filtered shift (-1M, -1Y, -2Y, -5Y, -18M, yearAgo)", chMultiYear, memMultiYear);
  console.log("  [OK] 2. Multi-year filtered time comparisons (-1M, -1Y, -2Y, -5Y, -18M, YoY%, yearAgo)");

  // 3. Long-range daily shift (-730 days = 2 years in days) + long-window movingAvg(90) + cumulative
  const qDailyLong: CubeQueryV2 = {
    v: 2,
    measures: ["eingang", "calc_2y_days", "calc_cum", "calc_mavg12", "calc_mavg90"],
    rows: [{ dim: TIME_DIM_KEY }],
    columns: [{ dim: "Measures" }],
    pages: [],
    dimensions: {
      [TIME_DIM_KEY]: {
        mode: "level",
        level: "Tag",
        timeFilter: {
          from: { kind: "exact", day: "2026-01-01" },
          to: { kind: "exact", day: "2026-06-30" },
        },
      },
      Measures: { mode: "members", members: [m("eingang"), m("calc_2y_days"), m("calc_cum"), m("calc_mavg12"), m("calc_mavg90")] },
    },
    calculated: [
      { key: "calc_2y_days", label: "-730d", expr: 'shift(eingang, "Tag", -730)' },
      { key: "calc_cum", label: "Cum", expr: "cumulative(eingang)" },
      { key: "calc_mavg12", label: "MA12", expr: "movingAvg(eingang, 12)", decimals: 2 },
      { key: "calc_mavg90", label: "MA90", expr: "movingAvg(eingang, 90)", decimals: 2 },
    ],
    totals: { rows: false },
  };
  const memDaily = await runMemoryOracle(multiYearRows, eingangDef, eingangCube, qDailyLong, null);
  const chDaily = runPlanLocallyOnRows(multiYearRows, eingangDef, eingangCube, qDailyLong, null);
  assertResultsMatch("Long-range daily -730d shift + cumulative + movingAvg(12/90)", chDaily, memDaily);
  console.log("  [OK] 3. Long-range daily -730d shift + cumulative + movingAvg(12 & 90)");

  // 4. parent(expr, Time) + parent(expr, Queue) + tuple + nested tuple(shift(...)) + cubeScope security
  const qContext: CubeQueryV2 = {
    v: 2,
    measures: ["eingang", "calc_qtr", "calc_crit", "calc_all_prio", "calc_crit_yoy", "calc_all_teams"],
    rows: [{ dim: TIME_DIM_KEY }],
    columns: [{ dim: "Measures" }],
    pages: ["Prioritaet"],
    dimensions: {
      [TIME_DIM_KEY]: {
        mode: "level",
        level: "Monat",
        timeFilter: { from: { kind: "exact", day: "2026-01-01" }, to: { kind: "exact", day: "2026-06-30" } },
      },
      Prioritaet: { mode: "all", page: { members: [m("Hoch")] } },
      Measures: {
        mode: "members",
        members: [m("eingang"), m("calc_qtr"), m("calc_crit"), m("calc_all_prio"), m("calc_crit_yoy"), m("calc_all_teams")],
      },
    },
    calculated: [
      { key: "calc_qtr", label: "Quarter", expr: "parent(eingang, Time)" },
      { key: "calc_crit", label: "Kritisch", expr: 'tuple(eingang, Prioritaet="Kritisch")' },
      { key: "calc_all_prio", label: "All Prios", expr: "tuple(eingang, Prioritaet=ALL)" },
      { key: "calc_crit_yoy", label: "Kritisch YoY", expr: 'tuple(shift(eingang, "Jahr", -1), Prioritaet="Kritisch")' },
      { key: "calc_all_teams", label: "Team ALL (scoped)", expr: "tuple(eingang, Team=ALL)" },
    ],
    totals: { rows: true },
  };
  // Scoped to ["technical"] ONLY — even `tuple(eingang, Team=ALL)` MUST NOT see "basic"!
  const memCtx = await runMemoryOracle(multiYearRows, eingangDef, eingangCube, qContext, ["technical"]);
  const chCtx = runPlanLocallyOnRows(multiYearRows, eingangDef, eingangCube, qContext, ["technical"]);
  assertResultsMatch("parent + tuple + nested tuple(shift) + cubeScope isolation", chCtx, memCtx);
  console.log("  [OK] 4. parent(Time), tuple, nested tuple(shift) & mandatory cubeScope isolation");

  // 5. Calculated dimension members: aggregate + formula on rows, columns, and page filters
  const qCalcMembers: CubeQueryV2 = {
    v: 2,
    measures: ["eingang", "geschlossen"],
    rows: [{ dim: "Prioritaet" }],
    columns: [{ dim: "Measures" }],
    pages: [],
    dimensions: {
      Prioritaet: { mode: "level", level: "Prioritaet" },
      Measures: { mode: "members", members: [m("eingang"), m("geschlossen")] },
    },
    calculatedMembers: [
      { dim: "Prioritaet", key: "cm_urgent", label: "Dringend", members: ["Kritisch", "Hoch"] },
      { dim: "Prioritaet", key: "cm_crit_pct", label: "Kritisch %", expr: "[Kritisch] / [ALL] * 100", unit: "%", decimals: 1 },
    ],
    totals: { rows: true },
  };
  const memCm = await runMemoryOracle(multiYearRows, eingangDef, eingangCube, qCalcMembers, null);
  const chCm = runPlanLocallyOnRows(multiYearRows, eingangDef, eingangCube, qCalcMembers, null);
  assertResultsMatch("calculatedMembers (aggregate + formula on rows)", chCm, memCm);

  // Formula calculated member on page filter: Team = [technical] - [basic]
  const qPageFormula: CubeQueryV2 = {
    v: 2,
    measures: ["eingang"],
    rows: [{ dim: "Queue" }],
    columns: [{ dim: "Measures" }],
    pages: ["Team"],
    dimensions: {
      Queue: { mode: "level", level: "Queue" },
      Team: { mode: "all", page: { members: [{ t: "cm", k: "cm_diff" }] } },
      Measures: { mode: "members", members: [m("eingang")] },
    },
    calculatedMembers: [
      { dim: "Team", key: "cm_diff", label: "Tech minus Basic", expr: "[technical] - [basic]" },
    ],
    totals: { rows: true },
  };
  const memPf = await runMemoryOracle(multiYearRows, eingangDef, eingangCube, qPageFormula, null);
  const chPf = runPlanLocallyOnRows(multiYearRows, eingangDef, eingangCube, qPageFormula, null);
  assertResultsMatch("calculatedMembers (formula on page filter)", chPf, memPf);
  console.log("  [OK] 5. calculatedMembers (aggregate & formula on rows and page filters)");

  // 5b. Multi-level hierarchy tree expansion (`+` click on Year -> Quarter -> Month, with hiddenParents & zero double-count totals)
  const qTreeExpand: CubeQueryV2 = {
    v: 2,
    measures: ["eingang", "geschlossen"],
    rows: [{ dim: TIME_DIM_KEY }],
    columns: [{ dim: "Measures" }],
    pages: [],
    dimensions: {
      [TIME_DIM_KEY]: {
        mode: "all",
        hierarchy: "default",
        expanded: ["__ALL__", "Jahr:2026", "Jahr:2026/Quartal:Q1 2026"],
      },
      Measures: { mode: "members", members: [m("eingang"), m("geschlossen")] },
    },
    totals: { rows: true },
  };
  const memTree = await runMemoryOracle(multiYearRows, eingangDef, eingangCube, qTreeExpand, null);
  const chTree = runPlanLocallyOnRows(multiYearRows, eingangDef, eingangCube, qTreeExpand, null);
  assertResultsMatch("Multi-level tree expansion (All -> Years -> 2026 Quarters -> Q1 Months)", chTree, memTree);
  // Also assert exact hierarchy metadata (depths, paths, expandable, expanded) on every row!
  for (let i = 0; i < memTree.rows.length; i++) {
    assert.deepEqual(chTree.rows[i]!.depths, memTree.rows[i]!.depths, `Tree row[${i}] depths mismatch`);
    assert.deepEqual(chTree.rows[i]!.paths, memTree.rows[i]!.paths, `Tree row[${i}] paths mismatch`);
    assert.deepEqual(chTree.rows[i]!.expandable, memTree.rows[i]!.expandable, `Tree row[${i}] expandable mismatch`);
    assert.deepEqual(chTree.rows[i]!.expanded, memTree.rows[i]!.expanded, `Tree row[${i}] expanded mismatch`);
  }

  const qTreeHiddenAll: CubeQueryV2 = {
    ...qTreeExpand,
    dimensions: {
      ...qTreeExpand.dimensions,
      [TIME_DIM_KEY]: {
        mode: "all",
        hierarchy: "default",
        expanded: ["__ALL__", "Jahr:2026"],
        hiddenParents: ["__ALL__"],
      },
    },
  };
  const memTreeHid = await runMemoryOracle(multiYearRows, eingangDef, eingangCube, qTreeHiddenAll, null);
  const chTreeHid = runPlanLocallyOnRows(multiYearRows, eingangDef, eingangCube, qTreeHiddenAll, null);
  assertResultsMatch("Multi-level tree expansion with hiddenParents=[__ALL__]", chTreeHid, memTreeHid);
  console.log("  [OK] 5b. Multi-level hierarchy tree expansion (+ drill, depth/path/expandable, hiddenParents & zero double-count totals)");

  // 6. Optional Live ClickHouse verification (runs automatically when ClickHouse is reachable)
  const chUrl = process.env.CLICKHOUSE_URL || "http://localhost:8123";
  let liveOk = false;
  try {
    const ping = await fetch(`${chUrl.replace(/\/+$/, "")}/ping`, { signal: AbortSignal.timeout(1500) });
    liveOk = ping.ok;
  } catch {
    liveOk = false;
  }

  if (liveOk) {
    const dbName = "cube_phase2_tmp";
    const admin = createClickHouseClient({
      url: chUrl,
      database: "default",
      username: process.env.CLICKHOUSE_USER || "cockpit",
      password: process.env.CLICKHOUSE_PASSWORD ?? "cockpit",
      timeoutMs: 15_000,
    });
    const queryClient = createClickHouseClient({
      url: chUrl,
      database: dbName,
      username: process.env.CLICKHOUSE_USER || "cockpit",
      password: process.env.CLICKHOUSE_PASSWORD ?? "cockpit",
      timeoutMs: 15_000,
    });
    const runner: ClickHouseRunner = createClickHouseRunner(queryClient, 15_000);
    try {
      await admin.command({ query: `DROP DATABASE IF EXISTS ${dbName}` });
      await admin.command({ query: `CREATE DATABASE ${dbName}` });
      await admin.command({
        query: `
          CREATE TABLE ${dbName}.tickets (
            id String, team LowCardinality(String), eingang_am String, geschlossen_am String,
            wiedereroeffnet_am String, queue LowCardinality(String), kanal LowCardinality(String),
            prioritaet LowCardinality(String), kundenstatus LowCardinality(String),
            bearbeiter String, erstantwort_stunden String, loesungszeit_stunden String
          ) ENGINE = MergeTree() ORDER BY (team, eingang_am)
        `,
      });
      await admin.insert({ table: `${dbName}.tickets`, values: multiYearRows, format: "JSONEachRow" });

      const chExec = createClickHouseExecutor(
        eingangDef,
        { id: "p2-live", database: dbName, table: "tickets", mode: "mergeTree" },
        runner,
        { log: false },
      );

      for (const [label, q, sc] of [
        ["Live CH: Multi-year filtered shift", qMultiYearFiltered, null],
        ["Live CH: Daily -730d + MA90", qDailyLong, null],
        ["Live CH: parent + tuple + cubeScope", qContext, ["technical"]],
        ["Live CH: calcMembers rows", qCalcMembers, null],
        ["Live CH: calcMembers page formula", qPageFormula, null],
        ["Live CH: Multi-level tree expansion", qTreeExpand, null],
        ["Live CH: Multi-level tree hiddenParents", qTreeHiddenAll, null],
      ] as const) {
        const mem = await runMemoryOracle(multiYearRows, eingangDef, eingangCube, q, sc);
        const { result: ch } = await executeThroughSeam(eingangCube, q, chExec, { teams: sc, today: TODAY });
        assertResultsMatch(label, ch, mem);
      }
      console.log("  [OK] 6. Live ClickHouse 24.8 parity PASSED for all 7 Phase 2 suites!");
    } finally {
      await admin.command({ query: `DROP DATABASE IF EXISTS ${dbName}` }).catch(() => undefined);
      await queryClient.close();
      await admin.close();
    }
  } else {
    console.log("  [SKIP] 6. Live ClickHouse check (ClickHouse not reachable at localhost:8123)");
  }

  console.log("ALL CLICKHOUSE OLAP PHASE 2 CHECKS PASSED.");
}

main().catch((err) => {
  console.error("ClickHouse Phase 2 check FAILED:", err);
  process.exit(1);
});
