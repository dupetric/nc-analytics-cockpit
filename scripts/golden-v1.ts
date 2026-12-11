/**
 * Golden master of the v1 query format: `npm run golden:check`
 *
 * `scripts/fixtures/v1-golden.json` holds v1 queries against the built-in cubes
 * on the sample data together with the result the engine produced BEFORE the
 * rebuild of the OLAP core (round 15b). The check runs every query again and
 * compares the projection below, so a stored report keeps giving the same table.
 *
 *   tsx scripts/golden-v1.ts            compare (exit 1 on the first differences)
 *   tsx scripts/golden-v1.ts --write    record the file (orchestrator only, before a rebuild)
 *
 * The recorded results are the reference. Never re-record to make a failing
 * engine pass; a wanted change of behaviour is decided case by case.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getCube } from "../src/lib/cube/cubes";
import { executeQuery } from "../src/lib/cube/engine";
import { sampleFacts } from "../src/lib/cube/facts";
import { CALC_FNS, cubeQuerySchema, type CubeQuery } from "../src/lib/cube/query";

type Team = "basic" | "technical";
type Raw = Record<string, unknown> & { measures: string[] };
interface GoldenCase {
  id: string;
  cube: string;
  team: Team;
  query: Raw;
  /** Projection of the result, or the error message when the engine rejects the query. */
  result?: unknown;
  error?: string;
}

const FILE = join(__dirname, "fixtures", "v1-golden.json");
const round = (v: number | null | undefined): number | null => (v === null || v === undefined ? null : Math.round(v * 1e6) / 1e6);
const nums = (a: (number | null)[] | undefined): (number | null)[] | null => (a ? a.map(round) : null);

/** What a stored report shows: headers, row labels, numbers, totals. Adapt the READING side only if the result type changes. */
function project(cubeId: string, team: Team, query: CubeQuery): unknown {
  const r = executeQuery(getCube(cubeId)!, sampleFacts(cubeId, team), query);
  return {
    columns: r.columnMeta.map((c) => [c.measure, c.member ?? null, c.label, c.measureLabel, c.memberLabel ?? null, c.decimals, c.unit ?? null, c.calc ?? null]),
    rowFields: r.rowFields.map((f) => [f.key, f.label]),
    columnField: r.columnField ? [r.columnField.key, r.columnField.label] : null,
    rows: r.rows.map((row) => [row.keys, row.labels, nums(row.values), nums(row.total)]),
    totals: nums(r.totals),
    grandTotal: nums(r.grandTotal),
    show: [r.show.totalRow, r.show.totalColumn],
    hiddenRows: r.hiddenRows,
    hiddenColumns: r.hiddenColumns ?? 0,
  };
}

function runCase(c: Pick<GoldenCase, "cube" | "team" | "query">): { result?: unknown; error?: string } {
  const parsed = cubeQuerySchema.safeParse(c.query);
  if (!parsed.success) return { error: `schema: ${parsed.error.issues[0]?.message ?? "invalid"}` };
  try {
    return { result: project(c.cube, c.team, parsed.data) };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

/** The queries to record: every feature of the v1 format on every built-in cube. */
function buildCases(): Omit<GoldenCase, "result" | "error">[] {
  const out: Omit<GoldenCase, "result" | "error">[] = [];
  const teams: Team[] = ["technical", "basic"];
  for (const cubeId of ["eingang", "tickets", "mitarbeiter"]) {
    const cube = getCube(cubeId)!;
    const dims = cube.dimensions.map((d) => d.key);
    const measures = cube.measures.map((m) => m.key);
    const m1 = measures[0]!;
    const m2 = measures[1] ?? m1;
    const some = measures.slice(0, 3);
    const add = (team: Team, name: string, query: Raw) => out.push({ id: `${cubeId}/${team}/${name}`, cube: cubeId, team, query });
    for (const team of teams) {
      add(team, "total", { measures });
      for (const d of dims) {
        add(team, `rows:${d}`, { measures, rows: [d] });
        add(team, `rows:${d}:sort-desc`, { measures: some, rows: [d], sort: { by: m1, dir: "desc" } });
        add(team, `rows:${d}:sort-label`, { measures: [m1], rows: [d], sort: { by: "label", dir: "desc" }, limit: 5 });
        add(team, `rows:${d}:top3`, { measures: some, rows: [d], top: { measure: m1, n: 3, dir: "top" } });
        add(team, `rows:${d}:bottom2`, { measures: [m1, m2], rows: [d], top: { measure: m2, n: 2, dir: "bottom" } });
        add(team, `rows:${d}:showEmpty`, { measures: [m1], rows: [d], showEmpty: true });
        add(team, `rows:${d}:noTotal`, { measures: [m1], rows: [d], totalRow: false });
        add(team, `rows:${d}:filter-gt`, { measures: [m1, m2], rows: [d], rowFilters: [{ measure: m1, op: "gt", value: 5 }] });
        add(team, `rows:${d}:filter-between`, { measures: [m1], rows: [d], rowFilters: [{ measure: m1, op: "between", value: 2, value2: 50 }] });
        for (const fn of CALC_FNS) {
          add(team, `rows:${d}:calc:${fn}`, { measures: [m1, m2], rows: [d], calcs: [{ of: m1, fn }] });
        }
        add(team, `rows:${d}:calcs+top+sort`, {
          measures: [m1],
          rows: [d],
          calcs: [{ of: m1, fn: "cumulative" }, { of: m1, fn: "pctOfTotal" }, { of: m1, fn: "prevChangePct" }],
          top: { measure: m1, n: 4, dir: "top" },
          sort: { by: `${m1}~pctOfTotal`, dir: "asc" },
        });
        add(team, `rows:${d}:calc-filter`, { measures: [m1], rows: [d], calcs: [{ of: m1, fn: "pctOfTotal" }], rowFilters: [{ measure: `${m1}~pctOfTotal`, op: "gte", value: 10 }] });
        add(team, `rows:${d}:calculated`, {
          measures: [m1, "calc_ratio", "calc_double"],
          rows: [d],
          calculated: [
            { key: "calc_ratio", label: "Ratio", expr: `${m1} / ${m2} * 100`, unit: "%", decimals: 1 },
            { key: "calc_double", label: "Double", expr: `round(max(${m1}, 1) * 2 + abs(${m1} - ${m2}), 2)` },
          ],
        });
        add(team, `rows:${d}:labels`, { measures: [m1], rows: [d], memberLabels: { [d]: { technical: "Tech", basic: "Base", Hoch: "High", VPS: "Virtual" } } });
      }
      for (let i = 0; i < dims.length; i++) {
        for (let j = 0; j < dims.length; j++) {
          if (i === j) continue;
          const a = dims[i]!;
          const b = dims[j]!;
          // A grid of pairs would explode: every dimension meets its two neighbours on each axis.
          if ((j - i + dims.length) % dims.length > 2) continue;
          add(team, `rows:${a},${b}`, { measures: [m1, m2], rows: [a, b] });
          add(team, `rows:${a},${b}:top`, { measures: [m1], rows: [a, b], top: { measure: m1, n: 5, dir: "top" }, calcs: [{ of: m1, fn: "pctOfTotal" }] });
          add(team, `cross:${a}x${b}`, { measures: [m1], rows: [a], columns: [b] });
          add(team, `cross:${a}x${b}:2m+totalCol`, { measures: [m1, m2], rows: [a], columns: [b], totalColumn: true });
          add(team, `cross:${a}x${b}:sort-total`, { measures: [m1], rows: [a], columns: [b], totalColumn: true, sort: { by: m1, dir: "desc", total: true } });
          add(team, `cross:${a}x${b}:calc`, { measures: [m1], rows: [a], columns: [b], calcs: [{ of: m1, fn: "pctOfTotal" }], totalColumn: true });
          add(team, `cross:${a}x${b}:showEmpty`, { measures: [m1], rows: [a], columns: [b], showEmpty: true });
          add(team, `filter:${a}|${b}`, { measures: some, rows: [a], pages: [b], filters: [{ dim: b, members: ["Hoch", "Kritisch", "technical", "VPS", "Webhosting", "E-Mail", "Mo", "KW 46", "Nov 2026", "2026"] }] });
        }
      }
    }
  }
  return out;
}

/** Specs of reports stored on this machine (built-in cubes only): the reports people actually built. */
function storedCases(dir: string): Omit<GoldenCase, "result" | "error">[] {
  const out: Omit<GoldenCase, "result" | "error">[] = [];
  if (!existsSync(dir)) return out;
  const seen = new Set<string>();
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".json"))) {
    const text = readFileSync(join(dir, f), "utf8");
    for (const m of text.matchAll(/cube=\\"([a-z0-9-]+)\\" spec='(\{.*?\})'/g)) {
      const cube = m[1]!;
      if (!["eingang", "tickets", "mitarbeiter"].includes(cube)) continue;
      let query: Raw;
      try {
        query = JSON.parse(m[2]!.replace(/\\"/g, '"').replace(/\\\\/g, "\\")) as Raw;
      } catch {
        continue;
      }
      const sig = `${cube}|${JSON.stringify(query)}`;
      if (seen.has(sig)) continue;
      seen.add(sig);
      for (const team of ["technical", "basic"] as Team[]) out.push({ id: `stored/${cube}/${team}/${seen.size}`, cube, team, query });
    }
  }
  return out;
}

if (process.argv.includes("--write")) {
  const stored = process.argv.find((a) => a.startsWith("--stored="))?.slice(9);
  const cases: GoldenCase[] = [...buildCases(), ...(stored ? storedCases(stored) : [])].map((c) => ({ ...c, ...runCase(c) }));
  mkdirSync(dirname(FILE), { recursive: true });
  writeFileSync(FILE, JSON.stringify(cases) + "\n", "utf8");
  const errors = cases.filter((c) => c.error).length;
  console.log(`recorded ${cases.length} cases (${cases.length - errors} results, ${errors} rejected) → ${FILE}`);
} else {
  const cases = JSON.parse(readFileSync(FILE, "utf8")) as GoldenCase[];
  let failed = 0;
  let checked = 0;
  for (const c of cases) {
    if (c.error !== undefined) continue; // a query v1 rejected is no reference for a result
    checked++;
    const now = runCase(c);
    const want = JSON.stringify(c.result);
    const got = now.error !== undefined ? `ERROR ${now.error}` : JSON.stringify(now.result);
    if (want === got) continue;
    failed++;
    if (failed <= 12) {
      let at = 0;
      while (at < want.length && want[at] === got[at]) at++;
      console.log(`FAIL – ${c.id}`);
      console.log(`  query: ${JSON.stringify(c.query)}`);
      console.log(`  Soll:  …${want.slice(Math.max(0, at - 60), at + 140)}`);
      console.log(`  Ist:   …${got.slice(Math.max(0, at - 60), at + 140)}`);
    }
  }
  console.log(failed === 0 ? `ALLE GOLDEN-CHECKS OK (${checked} Abfragen)` : `GOLDEN: ${failed} von ${checked} Abfragen weichen ab`);
  process.exit(failed === 0 ? 0 : 1);
}
