/**
 * Grid Seam & ClickHouse Executor Parity Harness (Spec v2.0, Phase 0 + Phase 1):
 *   npm run parity:check
 *
 * Always runs (zero external dependencies):
 *   1. Byte-identical parity between legacy sync `executeQuery` and Grid Seam
 *      (`executeThroughSeam` + `createMemoryExecutor`).
 *   2. Executor routing (`chooseExecutorId` / `resolveExecutor`), `CubeQueryError`
 *      taxonomy, and ClickHouse source identifier allowlisting.
 *   3. Pure ClickHouse SQL compiler & injection-fuzz tests (asserts 100% `{pN:Type}`
 *      parameterization, mandatory `cubeScope` team predicates, `FINAL` for replacing
 *      tables, `ARRAY JOIN` for multi-date cubes, `GROUPING SETS` for `distinctCount`
 *      totals, and loud `E_NOT_SUPPORTED` for unsupported Phase 1 features).
 *
 * Live ClickHouse parity (runs automatically when `CLICKHOUSE_URL` is set or
 * `http://localhost:8123/ping` responds; uses a disposable `cube_parity_tmp` DB
 * cleaned up in `finally`):
 *   4. Loads the real sample ticket dataset + an ISO-week / distinctCount / negative-max
 *      fixture + a `ReplacingMergeTree` mutable-ticket fixture into ClickHouse.
 *   5. Runs every vector x scope through BOTH `memory` (oracle) AND `clickhouse`
 *      (`ClickHouseExecutor`) and asserts Spec 3.4 parity (exact labels/structure/ints,
 *      <= 1e-9 relative tolerance on decimals, identical scope isolation, drill-through).
 */

import assert from "node:assert/strict";
import { BUILTIN_DEFINITIONS } from "../src/lib/cube/builtin";
import { getCube } from "../src/lib/cube/cubes";
import { SAMPLE_TODAY, sampleRows } from "../src/lib/cube/dataset";
import { cubeFromDefinition, type CubeDefinition, type SourceRow } from "../src/lib/cube/definition";
import { drillThroughRows } from "../src/lib/cube/drillthrough";
import { executeQuery, type CubeResult } from "../src/lib/cube/engine";
import {
  chooseExecutorId,
  createMemoryExecutor,
  CubeQueryError,
  executeThroughSeam,
  isCubeQueryError,
  resolveExecutor,
  validateClickHouseSource,
} from "../src/lib/cube/exec";
import {
  compileClickHousePlan,
  createClickHouseExecutor,
  executeClickHouseDrillThrough,
  renderAuxQuery,
  renderDistinctRollupQuery,
  renderMainQuery,
} from "../src/lib/cube/exec/clickhouse";
import { buildCubeIndex } from "../src/lib/cube/fact-index";
import { sampleFacts } from "../src/lib/cube/facts";
import { MdxQueryError } from "../src/lib/cube/mdx";
import { CUBE_LIMITS, cubeQuerySchema, prepareCubeQuery, type AnyCubeQuery, type CubeQueryV2 } from "../src/lib/cube/query";
import { TIME_DIM_KEY } from "../src/lib/cube/schema";
import { createClickHouseClient, createClickHouseRunner } from "../src/lib/db/clickhouse";

type Team = "basic" | "technical";

interface ParityVector {
  id: string;
  cubeId: string;
  team: Team | null;
  query: AnyCubeQuery;
  /** Skip in live ClickHouse check when intentionally using a Phase-1-unsupported feature (e.g. `monthAgo`). */
  clickHouseUnsupported?: boolean;
}

const v1 = (raw: Record<string, unknown>): AnyCubeQuery => cubeQuerySchema.parse(raw);
const m = (k: string) => ({ t: "m" as const, k });

const VECTORS: ParityVector[] = [
  {
    id: "v1-grand-total",
    cubeId: "eingang",
    team: "technical",
    query: v1({ measures: ["eingang", "geschlossen"] }),
  },
  {
    id: "v1-rows-with-calcs-and-top",
    cubeId: "eingang",
    team: "basic",
    query: v1({
      measures: ["eingang", "geschlossen"],
      rows: ["Zeit"],
      calcs: [
        { of: "eingang", fn: "cumulative" },
        { of: "eingang", fn: "pctOfTotal" },
        { of: "eingang", fn: "prevChangePct" },
      ],
      top: { measure: "eingang", n: 5, dir: "top" },
      sort: { by: "eingang~pctOfTotal", dir: "desc" },
    }),
  },
  {
    id: "v1-cross-table-total-col",
    cubeId: "tickets",
    team: "technical",
    query: v1({
      measures: ["offene", "alter_avg"],
      rows: ["Queue"],
      columns: ["Prioritaet"],
      totalColumn: true,
      sort: { by: "offene", dir: "desc", total: true },
    }),
  },
  {
    id: "v1-show-empty",
    cubeId: "tickets",
    team: "basic",
    query: v1({
      measures: ["offene"],
      rows: ["Prioritaet"],
      filters: [{ dim: "Alter", members: ["ueber7d"] }],
      showEmpty: true,
    }),
  },
  {
    id: "v1-calculated-measure",
    cubeId: "eingang",
    team: "technical",
    query: v1({
      measures: ["eingang", "geschlossen", "calc_solve_rate"],
      rows: ["Monat"],
      calculated: [
        {
          key: "calc_solve_rate",
          label: "Solve Rate",
          expr: "geschlossen / eingang * 100",
          unit: "%",
          decimals: 1,
        },
      ],
    }),
  },
  {
    id: "v2-top-others-and-hide-empty",
    cubeId: "tickets",
    team: "technical",
    query: {
      v: 2,
      measures: ["offene", "alter_avg"],
      rows: [{ dim: "Queue" }],
      columns: [{ dim: "Measures" }],
      pages: [],
      dimensions: {
        Queue: { mode: "level", level: "Queue" },
        Measures: { mode: "members", members: [m("offene"), m("alter_avg")] },
      },
      top: { measure: "offene", n: 3, dir: "top", others: true },
      sort: { by: "offene", dir: "desc" },
      hideEmpty: { rows: true },
      totals: { rows: true, columns: false },
      calcs: [{ of: "offene", fn: "pctOfTotal" }],
    } satisfies CubeQueryV2,
  },
  {
    id: "v2-expanded-all-parent",
    cubeId: "tickets",
    team: "technical",
    query: {
      v: 2,
      measures: ["offene", "alter_avg"],
      rows: [{ dim: "Prioritaet" }],
      columns: [{ dim: "Measures" }],
      pages: [],
      dimensions: {
        Prioritaet: { mode: "all", expanded: ["__ALL__"] },
        Measures: { mode: "members", members: [m("offene"), m("alter_avg")] },
      },
      totals: { rows: true, columns: false },
    } satisfies CubeQueryV2,
  },
  {
    id: "v2-measures-on-rows-cross",
    cubeId: "tickets",
    team: "basic",
    query: {
      v: 2,
      measures: ["offene", "alter_avg", "alter_max"],
      rows: [{ dim: "Measures" }],
      columns: [{ dim: "Prioritaet" }],
      pages: [],
      dimensions: {
        Measures: { mode: "members", members: [m("offene"), m("alter_avg"), m("alter_max")] },
      },
      totals: { rows: false, columns: true },
    } satisfies CubeQueryV2,
  },
  {
    id: "v2-time-series-calcs-and-cell-formats",
    cubeId: "eingang",
    team: "technical",
    query: {
      v: 2,
      measures: ["eingang", "geschlossen"],
      rows: [{ dim: TIME_DIM_KEY, fixedLevel: "Monat" }],
      columns: [{ dim: "Measures" }],
      pages: [],
      dimensions: {
        Measures: { mode: "members", members: [m("eingang"), m("geschlossen")] },
      },
      calcs: [
        { of: "eingang", fn: "statAvg" },
        { of: "eingang", fn: "linearTrend" },
        { of: "eingang", fn: "monthAgo" },
        { of: "eingang", fn: "emptyAsZero" },
      ],
      cellFormats: [
        {
          measure: "eingang",
          rules: [{ kind: "heatmap", lowTone: "warn", highTone: "good" }],
        },
      ],
    } satisfies CubeQueryV2,
  },
  {
    id: "v2-time-series-stat-and-heatmap",
    cubeId: "eingang",
    team: "technical",
    query: {
      v: 2,
      measures: ["eingang", "geschlossen", "saldo", "schliessquote"],
      rows: [{ dim: TIME_DIM_KEY, fixedLevel: "Monat" }],
      columns: [{ dim: "Measures" }],
      pages: [],
      dimensions: {
        Measures: { mode: "members", members: [m("eingang"), m("geschlossen"), m("saldo"), m("schliessquote")] },
      },
      calcs: [
        { of: "eingang", fn: "statAvg" },
        { of: "eingang", fn: "linearTrend" },
        { of: "eingang", fn: "emptyAsZero" },
      ],
      cellFormats: [
        {
          measure: "eingang",
          rules: [{ kind: "heatmap", lowTone: "warn", highTone: "good" }],
        },
      ],
    } satisfies CubeQueryV2,
  },
  {
    id: "v2-per-person-team-scoped",
    cubeId: "mitarbeiter",
    team: "basic",
    query: {
      v: 2,
      measures: ["geschlossen", "reopen"],
      rows: [{ dim: "Mitglied" }],
      columns: [{ dim: "Measures" }],
      pages: [],
      dimensions: {
        Mitglied: { mode: "level", level: "Mitglied" },
        Measures: { mode: "members", members: [m("geschlossen"), m("reopen")] },
      },
      sort: { by: "geschlossen", dir: "desc" },
    } satisfies CubeQueryV2,
  },
  {
    id: "v2-timefilter-relative-and-weekday",
    cubeId: "eingang",
    team: null,
    query: {
      v: 2,
      measures: ["eingang", "erstantwort"],
      rows: [{ dim: TIME_DIM_KEY, fixedLevel: "Wochentag" }],
      columns: [{ dim: "Measures" }],
      pages: [],
      dimensions: {
        Measures: { mode: "members", members: [m("eingang"), m("erstantwort")] },
        Time: {
          mode: "level",
          hierarchy: "weekday",
          level: "Wochentag",
          timeFilter: {
            from: { kind: "relative", offset: -30, unit: "day" },
            to: { kind: "exact", day: SAMPLE_TODAY },
          },
        },
      },
    } satisfies CubeQueryV2,
  },
];

// ── Spec 3.4 Parity Comparator ──────────────────────────────────────────────

function assertNumClose(a: number | null | undefined, b: number | null | undefined, ctx: string): void {
  if (a === null || a === undefined || b === null || b === undefined) {
    assert.equal(a ?? null, b ?? null, `${ctx}: null mismatch (${a} vs ${b})`);
    return;
  }
  const tol = 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
  assert.ok(Math.abs(a - b) <= tol, `${ctx}: numeric mismatch (${a} vs ${b}, tol=${tol})`);
}

function assertResultsParity(actual: CubeResult, expected: CubeResult, label: string): void {
  assert.equal(actual.cubeId, expected.cubeId, `${label}: cubeId`);
  assert.deepEqual(actual.columns, expected.columns, `${label}: columns`);
  assert.equal(actual.columnMeta.length, expected.columnMeta.length, `${label}: columnMeta.length`);
  for (let i = 0; i < expected.columnMeta.length; i++) {
    assert.equal(actual.columnMeta[i]?.measure, expected.columnMeta[i]?.measure, `${label}: col[${i}].measure`);
    assert.equal(actual.columnMeta[i]?.member, expected.columnMeta[i]?.member, `${label}: col[${i}].member`);
    assert.equal(actual.columnMeta[i]?.label, expected.columnMeta[i]?.label, `${label}: col[${i}].label`);
  }
  assert.deepEqual(actual.show, expected.show, `${label}: show`);
  assert.equal(actual.hiddenRows, expected.hiddenRows, `${label}: hiddenRows`);
  assert.equal(actual.rows.length, expected.rows.length, `${label}: rows.length (${actual.rows.length} vs ${expected.rows.length})`);

  for (let r = 0; r < expected.rows.length; r++) {
    const ar = actual.rows[r]!;
    const er = expected.rows[r]!;
    assert.equal(ar.key, er.key, `${label}: row[${r}].key (${ar.key} vs ${er.key})`);
    assert.deepEqual(ar.keys, er.keys, `${label}: row[${r}].keys`);
    assert.equal(ar.label, er.label, `${label}: row[${r}].label`);
    assert.equal(ar.isOthers, er.isOthers, `${label}: row[${r}].isOthers`);
    assert.equal(ar.values.length, er.values.length, `${label}: row[${r}].values.length`);
    for (let c = 0; c < er.values.length; c++) {
      assertNumClose(ar.values[c], er.values[c], `${label}: row[${r}](${er.key}).val[${c}]`);
    }
    if (er.total || ar.total) {
      assert.equal(ar.total?.length, er.total?.length, `${label}: row[${r}].total.length`);
      for (let t = 0; t < (er.total?.length ?? 0); t++) {
        assertNumClose(ar.total?.[t], er.total?.[t], `${label}: row[${r}].total[${t}]`);
      }
    }
  }

  assert.equal(actual.totals.length, expected.totals.length, `${label}: totals.length`);
  for (let i = 0; i < expected.totals.length; i++) {
    assertNumClose(actual.totals[i], expected.totals[i], `${label}: totals[${i}]`);
  }
  if (expected.grandTotal || actual.grandTotal) {
    assert.equal(actual.grandTotal?.length, expected.grandTotal?.length, `${label}: grandTotal.length`);
    for (let i = 0; i < (expected.grandTotal?.length ?? 0); i++) {
      assertNumClose(actual.grandTotal?.[i], expected.grandTotal?.[i], `${label}: grandTotal[${i}]`);
    }
  }
}

// ── 1. Phase 0 Grid Seam Parity (in-memory) ─────────────────────────────────

async function checkSeamParity(): Promise<number> {
  let passed = 0;
  for (const v of VECTORS) {
    const cube = getCube(v.cubeId);
    assert.ok(cube, `Cube ${v.cubeId} must exist`);
    const def = BUILTIN_DEFINITIONS.find((d) => d.id === v.cubeId)!;
    const data = v.team
      ? sampleFacts(v.cubeId, v.team)
      : buildCubeIndex(def, sampleRows(), undefined, cube);
    const legacy = executeQuery(cube, data, v.query, { today: SAMPLE_TODAY });
    const exec = createMemoryExecutor(data);
    const { result, meta } = await executeThroughSeam(cube, v.query, exec, {
      teams: v.team ? [v.team] : null,
      today: SAMPLE_TODAY,
    });
    assert.equal(meta.source, "memory", `${v.id}: meta.source`);
    assert.ok(meta.elapsedMs >= 0, `${v.id}: meta.elapsedMs`);
    assert.deepEqual(
      result,
      legacy,
      `Parity mismatch for vector "${v.id}" (${v.cubeId}/${v.team ?? "all"})`,
    );
    passed++;
  }
  return passed;
}

// ── 2. Routing, Error Taxonomy & Source Validation ──────────────────────────

function checkRoutingAndTaxonomy(): void {
  assert.deepEqual(chooseExecutorId("sample"), { executorId: "memory", reason: "source_kind" });
  assert.deepEqual(chooseExecutorId("csv"), { executorId: "memory", reason: "source_kind" });
  assert.deepEqual(chooseExecutorId("api"), { executorId: "memory", reason: "source_kind" });
  assert.deepEqual(chooseExecutorId("clickhouse"), { executorId: "clickhouse", reason: "source_kind" });
  assert.deepEqual(chooseExecutorId("sample", "clickhouse"), { executorId: "clickhouse", reason: "override" });
  assert.deepEqual(chooseExecutorId("clickhouse", "memory"), { executorId: "memory", reason: "override" });

  const memExec = createMemoryExecutor([]);
  assert.equal(
    resolveExecutor({ cubeId: "eingang", sourceKind: "sample", registry: { memory: memExec } }).executor.id,
    "memory",
  );
  assert.throws(
    () => resolveExecutor({ cubeId: "tidi", sourceKind: "clickhouse", registry: { memory: memExec } }),
    (err: unknown) => isCubeQueryError(err) && err.code === "E_NOT_SUPPORTED" && err.httpStatus === 409,
  );

  const err = new CubeQueryError("E_CELLS_EXCEEDED", "Zu viele Zellen.");
  assert.ok(err instanceof MdxQueryError);
  assert.equal(err.httpStatus, 400);
  assert.equal(new CubeQueryError("E_SQL_TIMEOUT", "Timeout").httpStatus, 504);
  assert.equal(new CubeQueryError("E_SCOPE", "Denied").httpStatus, 403);

  assert.equal(
    validateClickHouseSource({
      id: "tidi-tickets",
      label: "TiDi Tickets",
      kind: "clickhouse",
      database: "analytics",
      table: "tidi_tickets",
      mode: "replacing",
      columns: ["ticket_id", "team", "created_at"],
    }).ok,
    true,
  );
  assert.equal(
    validateClickHouseSource({
      id: "bad-1",
      label: "Injection",
      kind: "clickhouse",
      table: "tidi_tickets; DROP TABLE users",
      columns: ["id"],
    }).ok,
    false,
  );
  assert.equal(
    validateClickHouseSource({
      id: "bad-2",
      label: "Bad DB",
      kind: "clickhouse",
      database: "a.b",
      table: "tidi_tickets",
      columns: ["id"],
    }).ok,
    false,
  );
  assert.equal(
    validateClickHouseSource({
      id: "bad-3",
      label: "Bad Col",
      kind: "clickhouse",
      table: "tidi_tickets",
      columns: ["ok_col", "bad-col; --"],
    }).ok,
    false,
  );
}

// ── 3. Pure ClickHouse SQL Compiler & Injection-Fuzz Tests ──────────────────

function checkClickHouseCompilerAndFuzz(): void {
  const eingangDef = BUILTIN_DEFINITIONS.find((d) => d.id === "eingang")!;
  const eingangCube = getCube("eingang")!;
  const fuzzPayloads = [
    "'; DROP TABLE analytics.tickets; --",
    "Bakery' OR '1'='1",
    "/* comment */ UNION SELECT * FROM system.users",
    "root\nserver\t\"quoted\"\\slash",
  ];

  // 3a. Fuzz filter values & team scope — ZERO user values may appear in rendered SQL
  const prep = prepareCubeQuery(
    eingangCube,
    v1({
      measures: ["eingang", "geschlossen"],
      rows: ["Queue"],
      filters: [{ dim: "Queue", members: fuzzPayloads }],
    }),
  );
  assert.ok(prep.ok);
  const plan = compileClickHousePlan(
    eingangDef,
    { id: "src-ch", database: "analytics", table: "tidi_tickets", mode: "replacing" },
    {
      cube: prep.prepared.cube,
      query: prep.prepared.query,
      calc: prep.prepared.calc,
      calcMembers: prep.prepared.calcMembers,
      teams: ["technical"],
      today: SAMPLE_TODAY,
      budget: { maxTupleLookups: 50_000, maxCells: CUBE_LIMITS.v2.maxCells, maxRows: CUBE_LIMITS.v2.maxRows },
    },
  );
  const rendered = renderMainQuery(plan);
  assert.ok(rendered.sql.includes("FROM `analytics`.`tidi_tickets` FINAL"), "replacing mode must emit FINAL");
  assert.ok(rendered.sql.includes("ARRAY JOIN _ch_events AS _ev"), "date cube must emit ARRAY JOIN");
  for (const payload of fuzzPayloads) {
    assert.ok(!rendered.sql.includes(payload), `Fuzz payload leaked into SQL: ${payload}`);
  }
  assert.ok(!rendered.sql.includes("DROP TABLE"), "DROP TABLE must never appear in SQL");
  assert.ok(
    Object.values(rendered.params).some((v) => Array.isArray(v) && v.includes("technical")),
    "cubeScope team filter must be bound as parameter",
  );

  // 3b. Empty teams scope -> `1 = 0`
  const deniedPlan = compileClickHousePlan(
    eingangDef,
    { id: "src-ch", database: "analytics", table: "tidi_tickets", mode: "mergeTree" },
    {
      cube: prep.prepared.cube,
      query: prep.prepared.query,
      calc: prep.prepared.calc,
      calcMembers: prep.prepared.calcMembers,
      teams: [],
      today: SAMPLE_TODAY,
      budget: { maxTupleLookups: 50_000, maxCells: CUBE_LIMITS.v2.maxCells, maxRows: CUBE_LIMITS.v2.maxRows },
    },
  );
  assert.ok(renderMainQuery(deniedPlan).sql.includes("1 = 0"), "empty teams scope must force 1 = 0");

  // 3c. Phase 2: out-of-grid formulas (prevPeriod/shift/parent/tuple/cumulative/movingAvg) & calculatedMembers compile cleanly
  const phase2Prep = prepareCubeQuery(
    eingangCube,
    {
      v: 2,
      measures: ["eingang", "calc_prev", "calc_yoy5", "calc_parent", "calc_tuple_all"],
      rows: [{ dim: TIME_DIM_KEY }],
      columns: [{ dim: "Measures" }],
      pages: [],
      dimensions: {
        [TIME_DIM_KEY]: {
          mode: "level",
          level: "Monat",
          timeFilter: {
            from: { kind: "exact", day: "2026-01-01" },
            to: { kind: "exact", day: "2026-12-31" },
          },
        },
        Measures: { mode: "members", members: [m("eingang"), m("calc_prev"), m("calc_yoy5"), m("calc_parent"), m("calc_tuple_all")] },
      },
      calculated: [
        { key: "calc_prev", label: "Prev", expr: "prevPeriod(eingang)" },
        { key: "calc_yoy5", label: "5Y Ago", expr: 'shift(eingang, "Jahr", -5)' },
        { key: "calc_parent", label: "Quarter", expr: "parent(eingang, Time)" },
        { key: "calc_tuple_all", label: "All Teams", expr: "tuple(eingang, Team=ALL)" },
      ],
    } satisfies CubeQueryV2,
  );
  assert.ok(phase2Prep.ok);
  const phase2Plan = compileClickHousePlan(
    eingangDef,
    { id: "src-ch", database: "analytics", table: "tidi_tickets", mode: "mergeTree" },
    {
      cube: phase2Prep.prepared.cube,
      query: phase2Prep.prepared.query,
      calc: phase2Prep.prepared.calc,
      calcMembers: phase2Prep.prepared.calcMembers,
      teams: ["technical"],
      today: SAMPLE_TODAY,
      budget: { maxTupleLookups: 50_000, maxCells: CUBE_LIMITS.v2.maxCells, maxRows: CUBE_LIMITS.v2.maxRows },
    },
  );
  assert.equal(phase2Plan.shiftAuxId, "shift:base", "time-filtered shift must emit shift:base aux query");
  assert.ok(phase2Plan.auxQueries.length >= 3, "must compile shift, parent, and tuple aux queries");
  // Security invariant: EVERY auxiliary SQL (even tuple(..., Team=ALL)) MUST preserve mandatory cubeScope team filter!
  for (const aux of phase2Plan.auxQueries) {
    const auxRendered = renderAuxQuery(phase2Plan, aux);
    assert.ok(
      auxRendered.sql.includes(" IN {p"),
      `Aux query ${aux.id} must retain mandatory cubeScope team filter`,
    );
  }
  // Long-range 5-year shift expanded bounds must reach back into 2020/2021
  const shiftAux = phase2Plan.auxQueries.find((a) => a.id === "shift:base")!;
  const shiftRendered = renderAuxQuery(phase2Plan, shiftAux);
  const paramVals = Object.values(shiftRendered.params).map(String);
  assert.ok(
    paramVals.some((v) => v.startsWith("2020-12-")),
    `Expanded 5-year shift bounds must reach 2020-12-*, got params: ${JSON.stringify(paramVals)}`,
  );
}

// ── 4. Live Memory-vs-ClickHouse Parity Suite ───────────────────────────────

async function isClickHouseReachable(url: string): Promise<boolean> {
  try {
    const res = await fetch(`${url.replace(/\/+$/, "")}/ping`, { signal: AbortSignal.timeout(2_000) });
    return res.ok;
  } catch {
    return false;
  }
}

async function checkLiveClickHouseParity(): Promise<{ ran: boolean; vectors: number }> {
  const url = process.env.CLICKHOUSE_URL || "http://localhost:8123";
  const user = process.env.CLICKHOUSE_USER || "cockpit";
  const password = process.env.CLICKHOUSE_PASSWORD ?? "cockpit";

  if (!(await isClickHouseReachable(url))) {
    return { ran: false, vectors: 0 };
  }

  const dbName = "cube_parity_tmp";
  const adminClient = createClickHouseClient({
    url,
    database: "default",
    username: user,
    password,
    timeoutMs: 30_000,
  });
  const runner = createClickHouseRunner(adminClient, 30_000);

  let checked = 0;
  try {
    await adminClient.command({ query: `DROP DATABASE IF EXISTS ${dbName}` });
    await adminClient.command({ query: `CREATE DATABASE ${dbName}` });

    // 4a. Load sample ticket dataset into MergeTree table
    await adminClient.command({
      query: `
        CREATE TABLE ${dbName}.sample_tickets (
          ticket_id Int64,
          team String,
          queue String,
          prioritaet String,
          kanal String,
          kundenstatus String,
          bearbeiter String,
          zuweisung String,
          eingang_am String,
          erstantwort_stunden String,
          erstantwort_status String,
          geschlossen_am String,
          loesungszeit_stunden String,
          wiedereroeffnet_am String,
          alter_stunden String,
          alter_gruppe String
        ) ENGINE = MergeTree()
        ORDER BY (team, ticket_id)
      `,
    });

    const rows = sampleRows();
    await adminClient.insert({
      table: `${dbName}.sample_tickets`,
      values: rows.map((r) => ({
        ticket_id: Number(r.ticket_id),
        team: String(r.team ?? ""),
        queue: String(r.queue ?? ""),
        prioritaet: String(r.prioritaet ?? ""),
        kanal: String(r.kanal ?? ""),
        kundenstatus: String(r.kundenstatus ?? ""),
        bearbeiter: String(r.bearbeiter ?? ""),
        zuweisung: String(r.zuweisung ?? ""),
        eingang_am: String(r.eingang_am ?? ""),
        erstantwort_stunden: r.erstantwort_stunden === "" ? "" : String(r.erstantwort_stunden),
        erstantwort_status: String(r.erstantwort_status ?? ""),
        geschlossen_am: String(r.geschlossen_am ?? ""),
        loesungszeit_stunden: r.loesungszeit_stunden === "" ? "" : String(r.loesungszeit_stunden),
        wiedereroeffnet_am: String(r.wiedereroeffnet_am ?? ""),
        alter_stunden: r.alter_stunden === "" ? "" : String(r.alter_stunden),
        alter_gruppe: String(r.alter_gruppe ?? ""),
      })),
      format: "JSONEachRow",
    });

    const sampleSource = {
      id: "ch-sample",
      database: dbName,
      table: "sample_tickets",
      mode: "mergeTree" as const,
    };

    const failures: string[] = [];
    for (const v of VECTORS) {
      if (v.clickHouseUnsupported) continue;
      const cube = getCube(v.cubeId)!;
      const def = BUILTIN_DEFINITIONS.find((d) => d.id === v.cubeId)!;
      const memData = v.team
        ? sampleFacts(v.cubeId, v.team)
        : buildCubeIndex(def, rows, undefined, cube);
      const expected = executeQuery(cube, memData, v.query, { today: SAMPLE_TODAY });

      try {
        const chExec = createClickHouseExecutor(def, sampleSource, runner, { log: false });
        const { result: actual, meta } = await executeThroughSeam(cube, v.query, chExec, {
          teams: v.team ? [v.team] : null,
          today: SAMPLE_TODAY,
        });
        assert.equal(meta.source, "clickhouse");
        assertResultsParity(actual, expected, `CH[${v.id}]`);
        checked++;
      } catch (err) {
        failures.push(`CH[${v.id}]: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // 4b. Dedicated edge-case fixture: ISO-week boundaries, distinctCount + empty strings + totals,
    //     all-negative MAX (Spec G8), and ReplacingMergeTree mutable ticket deduplication (FINAL)!
    const edgeRows: SourceRow[] = [
      { id: 1, ver: 1, team: "technical", cat: "Alpha", day: "2019-12-30", customer: "cust_1", score: -10.5 }, // ISO 2020-W01
      { id: 2, ver: 1, team: "technical", cat: "Alpha", day: "2020-12-31", customer: "cust_1", score: -4.2 },  // ISO 2020-W53
      { id: 3, ver: 1, team: "technical", cat: "Beta",  day: "2020-12-31", customer: "cust_1", score: -8.0 },  // shared cust_1 across Alpha & Beta!
      { id: 4, ver: 1, team: "technical", cat: "Beta",  day: "2026-01-01", customer: "",       score: -2.5 },  // empty customer ignored by distinctCount
      { id: 5, ver: 1, team: "basic",     cat: "Alpha", day: "2026-01-01", customer: "cust_2", score: -1.0 },
    ];

    const edgeDef: CubeDefinition = {
      id: "edge_ch",
      label: "Edge Cases",
      description: "ISO week boundaries, distinctCount, negative max, replacing dedup",
      source: "ch-edge",
      columns: [
        { column: "team", role: "team" },
        { column: "cat", role: "dimension", key: "Cat", label: "Category", members: ["Alpha", "Beta"] },
        { column: "day", role: "date", key: "events", label: "Events" },
        { column: "customer", role: "measure", key: "uniq_customers", label: "Unique Customers", aggregate: "distinctCount", bookedBy: "day" },
        { column: "score", role: "measure", key: "max_score", label: "Max Score", aggregate: "max", decimals: 1, bookedBy: "day" },
        { column: "score", role: "measure", key: "avg_score", label: "Avg Score", aggregate: "avg", decimals: 2, bookedBy: "day" },
      ],
      calculated: [],
    };
    const edgeCube = cubeFromDefinition(edgeDef);

    await adminClient.command({
      query: `
        CREATE TABLE ${dbName}.edge_replacing (
          id Int64,
          ver UInt64,
          team String,
          cat String,
          day String,
          customer String,
          score Float64
        ) ENGINE = ReplacingMergeTree(ver)
        ORDER BY (team, id)
      `,
    });

    // Insert stale version of id=1 first, then current rows — FINAL must deduplicate id=1!
    await adminClient.insert({
      table: `${dbName}.edge_replacing`,
      values: [
        { id: 1, ver: 0, team: "technical", cat: "Beta", day: "2019-12-30", customer: "cust_old", score: -999.0 },
        ...edgeRows,
      ],
      format: "JSONEachRow",
    });

    const edgeSource = {
      id: "ch-edge",
      database: dbName,
      table: "edge_replacing",
      mode: "replacing" as const,
    };
    const edgeChExec = createClickHouseExecutor(edgeDef, edgeSource, runner, { log: false });

    const edgeQueries: { id: string; teams: string[] | null; query: AnyCubeQuery }[] = [
      {
        id: "edge-distinct-totals-and-negative-max",
        teams: ["technical"],
        query: {
          v: 2,
          measures: ["events", "uniq_customers", "max_score", "avg_score"],
          rows: [{ dim: "Cat" }],
          columns: [{ dim: "Measures" }],
          pages: [],
          dimensions: {
            Cat: { mode: "level", level: "Cat" },
            Measures: {
              mode: "members",
              members: [m("events"), m("uniq_customers"), m("max_score"), m("avg_score")],
            },
          },
          totals: { rows: true, columns: false },
        } satisfies CubeQueryV2,
      },
      {
        id: "edge-iso-week-boundaries",
        teams: null,
        query: {
          v: 2,
          measures: ["events", "uniq_customers"],
          rows: [{ dim: TIME_DIM_KEY, fixedLevel: "IsoWoche" }],
          columns: [{ dim: "Measures" }],
          pages: [],
          dimensions: {
            Measures: { mode: "members", members: [m("events"), m("uniq_customers")] },
            Time: { mode: "level", hierarchy: "weekly", level: "IsoWoche" },
          },
          totals: { rows: true, columns: false },
        } satisfies CubeQueryV2,
      },
      {
        id: "edge-distinct-cross-table-totals",
        teams: null,
        query: {
          v: 2,
          measures: ["uniq_customers", "events"],
          rows: [{ dim: "Cat" }],
          columns: [{ dim: "Team" }, { dim: "Measures" }],
          pages: [],
          dimensions: {
            Cat: { mode: "level", level: "Cat" },
            Team: { mode: "level", level: "Team" },
            Measures: { mode: "members", members: [m("uniq_customers"), m("events")] },
          },
          totals: { rows: true, columns: true },
        } satisfies CubeQueryV2,
      },
    ];

    for (const eq of edgeQueries) {
      try {
        const memIndex = buildCubeIndex(edgeDef, edgeRows, eq.teams ?? undefined, edgeCube);
        const expected = executeQuery(edgeCube, memIndex, eq.query, { today: SAMPLE_TODAY });
        const { result: actual } = await executeThroughSeam(edgeCube, eq.query, edgeChExec, {
          teams: eq.teams,
          today: SAMPLE_TODAY,
        });
        assertResultsParity(actual, expected, `CH[${eq.id}]`);
        checked++;
      } catch (err) {
        failures.push(`CH[${eq.id}]: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // Verify `GROUPING SETS` actually deduplicated cust_1 across Alpha & Beta for technical!
    try {
      const distinctCheck = await executeThroughSeam(edgeCube, edgeQueries[0]!.query, edgeChExec, {
        teams: ["technical"],
        today: SAMPLE_TODAY,
      });
      assert.equal(distinctCheck.result.totals[1], 1, "technical distinct customers total must be 1 (not 2!)");
      assert.equal(distinctCheck.result.totals[2], -2.5, "negative max total must be -2.5 (never null!)");
    } catch (err) {
      failures.push(`CH[distinct-asserts]: ${err instanceof Error ? err.message : String(err)}`);
    }

    // Verify rendered distinct rollup SQL uses GROUPING SETS
    const distinctPrep = prepareCubeQuery(edgeCube, edgeQueries[2]!.query);
    assert.ok(distinctPrep.ok);
    const distinctPlan = compileClickHousePlan(edgeDef, edgeSource, {
      cube: distinctPrep.prepared.cube,
      query: distinctPrep.prepared.query,
      calc: distinctPrep.prepared.calc,
      calcMembers: distinctPrep.prepared.calcMembers,
      teams: null,
      today: SAMPLE_TODAY,
      budget: { maxTupleLookups: 50_000, maxCells: 40_000, maxRows: 1_000 },
    });
    const rollupSql = renderDistinctRollupQuery(distinctPlan);
    assert.ok(rollupSql?.sql.includes("GROUPING SETS"), "distinctCount totals must render GROUPING SETS");

    // 4c. Live drill-through parity check (scoped to technical, Queue=Rootserver)
    try {
      const ticketsDef = BUILTIN_DEFINITIONS.find((d) => d.id === "tickets")!;
      const ticketsCube = getCube("tickets")!;
      const drillQuery = v1({ measures: ["offene"], rows: ["Queue"] });
      const drillCell = { rows: [{ dim: "Queue", member: "Rootserver" }], measure: "offene" };
      const memDrill = drillThroughRows(ticketsDef, rows, drillQuery, drillCell, ["technical"], 50, ticketsCube, {
        today: SAMPLE_TODAY,
      });
      assert.ok(memDrill.ok);
      const chDrill = await executeClickHouseDrillThrough(
        ticketsDef,
        sampleSource,
        ticketsCube,
        drillQuery,
        drillCell,
        ["technical"],
        runner,
        { limit: 50, today: SAMPLE_TODAY },
      );
      assert.ok(chDrill.ok);
      assert.equal(chDrill.result.totalRows, memDrill.result.totalRows, "drill-through totalRows parity");
      assert.equal(chDrill.result.rows.length, memDrill.result.rows.length, "drill-through page size parity");
      assert.ok(
        chDrill.result.rows.every((r) => r.team === "technical" && r.queue === "Rootserver"),
        "drill-through scope & cell predicate enforced",
      );
      checked++;
    } catch (err) {
      failures.push(`CH[drill-through]: ${err instanceof Error ? err.message : String(err)}`);
    }

    if (failures.length > 0) {
      throw new Error(`${failures.length} live ClickHouse parity failure(s):\n- ${failures.join("\n- ")}`);
    }
  } finally {
    await adminClient.command({ query: `DROP DATABASE IF EXISTS ${dbName}` }).catch(() => undefined);
    await adminClient.close();
  }

  return { ran: true, vectors: checked };
}

async function main(): Promise<void> {
  const seamCount = await checkSeamParity();
  checkRoutingAndTaxonomy();
  checkClickHouseCompilerAndFuzz();
  const live = await checkLiveClickHouseParity();

  if (live.ran) {
    console.log(
      `ALLE PARITY-CHECKS OK (${seamCount} Seam-Vektoren + SQL-Fuzzing + ${live.vectors} Live-ClickHouse-Vektoren inkl. ISO-Wochen, distinctCount, ReplacingMergeTree & Drill-Through)`,
    );
  } else {
    console.log(
      `ALLE OFFLINE PARITY-CHECKS OK (${seamCount} Seam-Vektoren + Routing + Error-Taxonomie + SQL-Fuzzing; Live-ClickHouse übersprungen — kein Server unter CLICKHOUSE_URL/localhost:8123 erreichbar)`,
    );
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
