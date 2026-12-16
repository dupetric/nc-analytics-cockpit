/**
 * ClickHouse 1M-Row Benchmark (Spec v2.0, Phase 1): `npm run cube:bench`
 *
 * Generates 1,000,000 synthetic support-ticket rows inside a disposable
 * ClickHouse database (`cube_bench_tmp`), runs representative queries through
 * the real `ClickHouseExecutor` + `executeThroughSeam` pipeline (5 warm runs
 * each), reports p50 / p95 latencies, and drops `cube_bench_tmp` on exit.
 *
 * Env overrides:
 *   CLICKHOUSE_URL       (default: http://localhost:8123)
 *   CLICKHOUSE_USER      (default: cockpit)
 *   CLICKHOUSE_PASSWORD  (default: cockpit)
 *   BENCH_ROWS           (default: 1000000)
 */

import { cubeFromDefinition, type CubeDefinition } from "../src/lib/cube/definition";
import { executeThroughSeam } from "../src/lib/cube/exec";
import { createClickHouseExecutor, executeClickHouseDrillThrough } from "../src/lib/cube/exec/clickhouse";
import { cubeQuerySchema, type AnyCubeQuery, type CubeQueryV2 } from "../src/lib/cube/query";
import { TIME_DIM_KEY } from "../src/lib/cube/schema";
import { createClickHouseClient, createClickHouseRunner } from "../src/lib/db/clickhouse";

const v1 = (raw: Record<string, unknown>): AnyCubeQuery => cubeQuerySchema.parse(raw);
const m = (k: string) => ({ t: "m" as const, k });

const BENCH_TODAY = "2025-12-31";
const RUNS = 5;

function percentile(sorted: readonly number[], p: number): number {
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round((sorted[idx] ?? 0) * 10) / 10;
}

async function main(): Promise<void> {
  const url = process.env.CLICKHOUSE_URL || "http://localhost:8123";
  const user = process.env.CLICKHOUSE_USER || "cockpit";
  const password = process.env.CLICKHOUSE_PASSWORD ?? "cockpit";
  const rowCount = Math.max(10_000, Number(process.env.BENCH_ROWS ?? "1000000"));
  const dbName = "cube_bench_tmp";

  const client = createClickHouseClient({
    url,
    database: "default",
    username: user,
    password,
    timeoutMs: 60_000,
  });
  const runner = createClickHouseRunner(client, 60_000);

  const def: CubeDefinition = {
    id: "bench_tickets",
    label: "Benchmark Support Tickets",
    description: "Synthetic support tickets for ClickHouse OLAP benchmarking",
    source: "ch-bench",
    columns: [
      { column: "team", role: "team" },
      { column: "queue", role: "dimension", key: "Queue", label: "Queue" },
      { column: "product", role: "dimension", key: "Product", label: "Product" },
      { column: "created_day", role: "date", key: "incoming", label: "Incoming" },
      { column: "amount", role: "measure", key: "amount_sum", label: "Amount", aggregate: "sum", decimals: 2, bookedBy: "created_day" },
      { column: "amount", role: "measure", key: "amount_avg", label: "Avg Amount", aggregate: "avg", decimals: 2, bookedBy: "created_day" },
      { column: "customer_id", role: "measure", key: "uniq_customers", label: "Unique Customers", aggregate: "distinctCount", bookedBy: "created_day" },
    ],
    calculated: [
      { key: "rev_per_customer", label: "Rev / Customer", formula: "amount_sum / uniq_customers", decimals: 2 },
    ],
  };
  const cube = cubeFromDefinition(def);

  try {
    console.log(`Generating ${rowCount.toLocaleString("en-US")} synthetic rows in ClickHouse (${url})...`);
    const tGen = performance.now();
    await client.command({ query: `DROP DATABASE IF EXISTS ${dbName}` });
    await client.command({ query: `CREATE DATABASE ${dbName}` });
    await client.command({
      query: `
        CREATE TABLE ${dbName}.tickets_bench (
          id UInt64,
          created_day Date32,
          team LowCardinality(String),
          queue LowCardinality(String),
          product LowCardinality(String),
          amount Float64,
          customer_id String
        ) ENGINE = MergeTree()
        PARTITION BY toYYYYMM(created_day)
        ORDER BY (team, created_day, queue)
      `,
    });
    await client.command({
      query: `
        INSERT INTO ${dbName}.tickets_bench
        SELECT
          number AS id,
          toDate32('2023-01-01') + toInt32(number % 1095) AS created_day,
          concat('team_', toString(number % 10)) AS team,
          concat('queue_', toString((number / 10) % 20)) AS queue,
          concat('prod_', toString((number / 10) % 200)) AS product,
          round((number % 10000) / 100.0, 2) AS amount,
          concat('usr_', toString((number * 7919) % 50000)) AS customer_id
        FROM numbers(${rowCount})
      `,
    });
    const genSec = ((performance.now() - tGen) / 1000).toFixed(2);
    console.log(`Loaded ${rowCount.toLocaleString("en-US")} rows in ${genSec} s.\n`);

    const source = { id: "ch-bench", database: dbName, table: "tickets_bench", mode: "mergeTree" as const };
    const exec = createClickHouseExecutor(def, source, runner, { log: false });

    const cases: { name: string; teams: string[] | null; query: AnyCubeQuery }[] = [
      {
        name: "Grand total (sum + avg)",
        teams: null,
        query: v1({ measures: ["incoming", "amount_sum", "amount_avg"] }),
      },
      {
        name: "IsoYear x Queue (additive)",
        teams: null,
        query: {
          v: 2,
          measures: ["incoming", "amount_sum", "amount_avg"],
          rows: [{ dim: TIME_DIM_KEY, fixedLevel: "IsoJahr" }, { dim: "Queue" }],
          columns: [{ dim: "Measures" }],
          pages: [],
          dimensions: {
            Queue: { mode: "level", level: "Queue" },
            Measures: { mode: "members", members: [m("incoming"), m("amount_sum"), m("amount_avg")] },
            Time: { mode: "level", hierarchy: "weekly", level: "IsoJahr" },
          },
        } satisfies CubeQueryV2,
      },
      {
        name: "Cross table: Queue x Team (+30% cubeScope)",
        teams: ["team_0", "team_1", "team_2"],
        query: v1({ measures: ["incoming", "amount_sum"], rows: ["Queue"], columns: ["Team"], totalColumn: true }),
      },
      {
        name: "TimeFilter (1 quarter, 8% slice) by Month",
        teams: null,
        query: {
          v: 2,
          measures: ["incoming", "amount_sum"],
          rows: [{ dim: TIME_DIM_KEY, fixedLevel: "Monat" }],
          columns: [{ dim: "Measures" }],
          pages: [],
          dimensions: {
            Measures: { mode: "members", members: [m("incoming"), m("amount_sum")] },
            Time: {
              mode: "level",
              hierarchy: "default",
              level: "Monat",
              timeFilter: { from: { kind: "exact", day: "2025-01-01" }, to: { kind: "exact", day: "2025-03-31" } },
            },
          },
        } satisfies CubeQueryV2,
      },
      {
        name: "distinctCount (50k uniq) + GROUPING SETS totals",
        teams: null,
        query: {
          v: 2,
          measures: ["incoming", "uniq_customers", "rev_per_customer"],
          rows: [{ dim: TIME_DIM_KEY, fixedLevel: "IsoJahr" }, { dim: "Queue" }],
          columns: [{ dim: "Measures" }],
          pages: [],
          dimensions: {
            Queue: { mode: "level", level: "Queue" },
            Measures: { mode: "members", members: [m("incoming"), m("uniq_customers"), m("rev_per_customer")] },
            Time: { mode: "level", hierarchy: "weekly", level: "IsoJahr" },
          },
          totals: { rows: true, columns: false },
        } satisfies CubeQueryV2,
      },
      {
        name: "Top-20 Products + All others",
        teams: null,
        query: {
          v: 2,
          measures: ["incoming", "amount_sum", "amount_avg"],
          rows: [{ dim: "Product" }],
          columns: [{ dim: "Measures" }],
          pages: [],
          dimensions: {
            Product: { mode: "level", level: "Product" },
            Measures: { mode: "members", members: [m("incoming"), m("amount_sum"), m("amount_avg")] },
          },
          top: { measure: "amount_sum", n: 20, dir: "top", others: true },
          totals: { rows: true, columns: false },
        } satisfies CubeQueryV2,
      },
    ];

    const tableRows: { Query: string; RowsOut: number; "p50 (ms)": number; "p95 (ms)": number }[] = [];

    for (const c of cases) {
      // Warmup
      const warm = await executeThroughSeam(cube, c.query, exec, { teams: c.teams, today: BENCH_TODAY });
      const times: number[] = [];
      for (let i = 0; i < RUNS; i++) {
        const t0 = performance.now();
        await executeThroughSeam(cube, c.query, exec, { teams: c.teams, today: BENCH_TODAY });
        times.push(performance.now() - t0);
      }
      times.sort((a, b) => a - b);
      tableRows.push({
        Query: c.name,
        RowsOut: warm.result.rows.length,
        "p50 (ms)": percentile(times, 50),
        "p95 (ms)": percentile(times, 95),
      });
    }

    // Drill-through benchmark (100 rows)
    const drillQ = v1({ measures: ["incoming"], rows: ["Queue"] });
    const drillCell = { rows: [{ dim: "Queue", member: "queue_0" }], measure: "incoming" };
    await executeClickHouseDrillThrough(def, source, cube, drillQ, drillCell, ["team_0"], runner, {
      limit: 100,
      today: BENCH_TODAY,
    });
    const dTimes: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      const t0 = performance.now();
      await executeClickHouseDrillThrough(def, source, cube, drillQ, drillCell, ["team_0"], runner, {
        limit: 100,
        today: BENCH_TODAY,
      });
      dTimes.push(performance.now() - t0);
    }
    dTimes.sort((a, b) => a - b);
    tableRows.push({
      Query: "Drill-through (100 rows, team-scoped)",
      RowsOut: 100,
      "p50 (ms)": percentile(dTimes, 50),
      "p95 (ms)": percentile(dTimes, 95),
    });

    console.table(tableRows);
  } finally {
    await client.command({ query: `DROP DATABASE IF EXISTS ${dbName}` }).catch(() => undefined);
    await client.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
