/**
 * Verification suite for Global Dashboard Filters (`npm run dashboard-filters:check`):
 *   1. URL parameter parsing & strict sanitization (invalid dates, inverted ranges, invalid team keys, defaults, `?filters=none`)
 *   2. Query-string round-trip serialization (`dashboardFilterQueryString`)
 *   3. Non-destructive query override (`applyDashboardFiltersToQuery`) on v1 & v2 queries
 *   4. Cube capability filtering (cubes without Time or Team stay untouched, never throwing)
 *   5. Synergy with ClickHouse OLAP Phase 2: applying a global `ytd` / `last_24_months` / custom filter
 *      preserves `shift(eingang, "Jahr", -1)` via `shift:base` expanded-window auxiliary SQL
 *   6. Security invariant: `?team=technical` NEVER bypasses `cubeScope` team restriction (`teams: ["basic"]`)
 */

import assert from "node:assert/strict";
import { BUILTIN_DEFINITIONS } from "../src/lib/cube/builtin";
import { cubeFromDefinition, type CubeDefinition } from "../src/lib/cube/definition";
import { compileClickHousePlan } from "../src/lib/cube/exec/clickhouse";
import { buildCubeIndex } from "../src/lib/cube/fact-index";
import { executeQuery } from "../src/lib/cube/engine";
import { CUBE_LIMITS, cubeQuerySchema, prepareCubeQuery, type CubeQueryV2 } from "../src/lib/cube/query";
import { TIME_DIM_KEY } from "../src/lib/cube/schema";
import {
  applyDashboardFiltersToQuery,
  dashboardFilterQueryString,
  hasActiveDashboardFilter,
  parseDashboardFilterParams,
  resolveDashboardTimeBounds,
} from "../src/lib/dashboard/filters";
import { sampleRows, SAMPLE_TODAY } from "../src/lib/cube/dataset";

const TODAY = "2026-06-15";

function main(): void {
  console.log("Running Global Dashboard Filters verification suite...");

  // 1. URL parsing & strict sanitization
  assert.deepEqual(parseDashboardFilterParams({}), {});
  assert.equal(hasActiveDashboardFilter(parseDashboardFilterParams({})), false);

  assert.deepEqual(parseDashboardFilterParams({ period: "last_3_years", team: "technical" }), {
    period: "last_3_years",
    team: "technical",
  });
  assert.deepEqual(parseDashboardFilterParams({ period: "ytd", team: "cloud-ops_1" }), {
    period: "ytd",
    team: "cloud-ops_1",
  });

  // Invalid period / invalid calendar date / inverted range / SQL-injection team key are cleanly stripped
  assert.deepEqual(
    parseDashboardFilterParams({ period: "hacked_preset", team: "technical; DROP TABLE" }),
    {},
  );
  assert.deepEqual(
    parseDashboardFilterParams({ from: "2026-02-31", to: "2026-03-01" }),
    { period: "custom", to: "2026-03-01" },
  );
  assert.deepEqual(
    parseDashboardFilterParams({ from: "2026-08-01", to: "2026-01-01" }),
    {},
    "Inverted date range from > to must be ignored",
  );

  // Dashboard defaults + explicit `?filters=none` clearing + disabled bar
  const defaults = { enabled: true, defaultPeriod: "last_12_months" as const, defaultTeam: "basic" };
  assert.deepEqual(parseDashboardFilterParams({}, defaults), {
    period: "last_12_months",
    team: "basic",
  });
  assert.deepEqual(parseDashboardFilterParams({ filters: "none" }, defaults), { cleared: true });
  assert.deepEqual(parseDashboardFilterParams({ period: "last_5_years" }, { enabled: false }), {});
  console.log("  [OK] 1. URL parsing, strict date/team validation, defaults & clear semantics");

  // 2. Query string round-trip
  assert.equal(dashboardFilterQueryString({ period: "last_5_years", team: "technical" }), "?period=last_5_years&team=technical");
  assert.equal(
    dashboardFilterQueryString({ period: "custom", from: "2024-01-01", to: "2026-06-30" }),
    "?from=2024-01-01&to=2026-06-30",
  );
  assert.equal(dashboardFilterQueryString({ cleared: true }, defaults), "?filters=none");
  assert.equal(dashboardFilterQueryString({}), "");
  assert.deepEqual(resolveDashboardTimeBounds({ period: "last_3_years" }, TODAY), {
    from: "2024-01-01",
    to: "2026-12-31",
  });
  console.log("  [OK] 2. Query-string serialization & time bound resolution");

  // 3. Non-destructive v1 & v2 overrides + cube without Time/Team
  const eingangDef = BUILTIN_DEFINITIONS.find((d) => d.id === "eingang")!;
  const eingangCube = cubeFromDefinition(eingangDef, undefined, { groupsAreHeadings: true });

  const v1Query = cubeQuerySchema.parse({ measures: ["eingang"], rows: ["Monat"] });
  const untouched = applyDashboardFiltersToQuery(eingangCube, v1Query, {}, TODAY);
  assert.equal(untouched.query, v1Query, "Inactive filter must return original query reference untouched");
  assert.deepEqual(untouched.applied, []);

  const overriddenV1 = applyDashboardFiltersToQuery(
    eingangCube,
    v1Query,
    { period: "ytd", team: "technical" },
    TODAY,
  );
  assert.deepEqual(overriddenV1.applied, ["time", "team"]);
  assert.equal((overriddenV1.query as CubeQueryV2).v, 2);
  assert.deepEqual((overriddenV1.query as CubeQueryV2).dimensions[TIME_DIM_KEY]?.timeFilter, {
    from: { kind: "exact", day: "2026-01-01" },
    to: { kind: "exact", day: "2026-06-15" },
  });
  assert.deepEqual((overriddenV1.query as CubeQueryV2).dimensions.Team?.page?.members, [{ t: "m", k: "technical" }]);

  // Cube without Time or Team dimension stays completely untouched
  const plainDef: CubeDefinition = {
    id: "plain",
    label: "Plain",
    description: "",
    source: "s",
    columns: [{ column: "cat", key: "Cat", label: "Cat", role: "dimension" }],
    rowCount: { key: "n", label: "N" },
    calculated: [],
  };
  const plainCube = cubeFromDefinition(plainDef, undefined, { groupsAreHeadings: true });
  const plainQuery = cubeQuerySchema.parse({ measures: ["n"], rows: ["Cat"] });
  const plainRes = applyDashboardFiltersToQuery(
    plainCube,
    plainQuery,
    { period: "last_5_years", team: "basic" },
    TODAY,
  );
  assert.deepEqual(plainRes.applied, []);
  assert.equal(plainRes.query, plainQuery);
  console.log("  [OK] 3. Non-destructive v1/v2 overrides & capability-aware cube skipping");

  // 4. ClickHouse OLAP Phase 2 synergy: global time filter preserves multi-year shift via `shift:base`
  const qYoY: CubeQueryV2 = {
    v: 2,
    measures: ["eingang", "calc_yoy"],
    rows: [{ dim: TIME_DIM_KEY }],
    columns: [{ dim: "Measures" }],
    pages: [],
    dimensions: {
      [TIME_DIM_KEY]: { mode: "level", level: "Monat" },
      Measures: { mode: "members", members: [{ t: "m", k: "eingang" }, { t: "m", k: "calc_yoy" }] },
    },
    calculated: [{ key: "calc_yoy", label: "Year Ago", expr: 'shift(eingang, "Jahr", -1)' }],
  };
  const filteredYoY = applyDashboardFiltersToQuery(
    eingangCube,
    qYoY,
    { period: "ytd", team: "basic" },
    TODAY,
  );
  const prep = prepareCubeQuery(eingangCube, filteredYoY.query);
  assert.ok(prep.ok, prep.ok ? "" : prep.error);
  const plan = compileClickHousePlan(
    eingangDef,
    { id: "src-1", database: "analytics", table: "silver_eingang", mode: "mergeTree" },
    {
      cube: prep.prepared.cube,
      query: prep.prepared.query,
      calc: prep.prepared.calc,
      calcMembers: prep.prepared.calcMembers,
      teams: ["basic"],
      today: TODAY,
      budget: { maxTupleLookups: 50_000, maxCells: CUBE_LIMITS.v2.maxCells, maxRows: CUBE_LIMITS.v2.maxRows },
    },
  );
  assert.equal(plan.shiftAuxId, "shift:base", "Global dashboard timeFilter on YoY tile must compile Phase 2 shift:base aux query");
  console.log("  [OK] 4. ClickHouse OLAP Phase 2 synergy (global YTD filter preserves YoY shift:base)");

  // 5. Security invariant: global `?team=technical` NEVER leaks data when viewer is scoped to `["basic"]`
  const mitarbeiterDef = BUILTIN_DEFINITIONS.find((d) => d.id === "mitarbeiter")!;
  const mitarbeiterCube = cubeFromDefinition(mitarbeiterDef, undefined, { groupsAreHeadings: true });
  const scopedIndex = buildCubeIndex(mitarbeiterDef, sampleRows(), ["basic"], mitarbeiterCube);
  const qMitarbeiter = cubeQuerySchema.parse({ measures: ["geschlossen"], rows: ["Mitglied"] });
  const forgedTeam = applyDashboardFiltersToQuery(
    mitarbeiterCube,
    qMitarbeiter,
    { team: "technical" },
    SAMPLE_TODAY,
  );
  const resScoped = executeQuery(mitarbeiterCube, scopedIndex, forgedTeam.query, { today: SAMPLE_TODAY });
  assert.equal(resScoped.rows.length, 0, "Viewer scoped to basic MUST see 0 rows when filtering ?team=technical");
  console.log("  [OK] 5. Security invariant (global ?team=technical cannot bypass cubeScope isolation)");

  console.log("ALL GLOBAL DASHBOARD FILTER CHECKS PASSED.");
}

main();
