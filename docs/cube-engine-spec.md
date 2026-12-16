# Cube Engine Specification — SQL Executor, Pre-Aggregation & the Coding Query Interface

**Status:** approved for implementation — **v2.0 Architecture Update (2026-12-15): ClickHouse + Grid Seam (D1a) approved by owner.**
- **D1 = (a) GRID SEAM** is now **DECIDED** (unblocks Phase 0).
- **Primary large-scale OLAP engine = ClickHouse (Apache 2.0)** in a dedicated container per white-label customer instance (replacing Postgres ROLAP + Mondrian RAG pre-agg). PostgreSQL remains the transactional app database (`users`, `teams`, `settings`, `report_definitions`, `cube_definitions`).
- **Section 5.8 (Mondrian RAG pre-aggregation) is ELIMINATED** — ClickHouse's columnar storage, vectorized execution, built-in query cache, and optional native Materialized Views obsolete custom `agg_*` tables and bitmask matchers.
- Section 8 findings (`E1`, `E2`, `E4`) and Section 3 golden behavior contract remain **binding** across all executors. Where v2.0 sections disagree with v1.0–v1.4 PG-ROLAP text, v2.0 wins.
**Audience:** the implementing AI agent (Gemini "neon high") working in this repository.
**Companion evidence (human reference, not required to read):** `eazybi_reverse\MDX_TO_SQL_CAPTURE.md`
(live MDX→SQL captures from a real eazyBI 9.1.1 install) and `eazybi_reverse\MONDIAN_FORK_DIFF.md`
(fork diff vs. pinned upstream base `a02b30b0fe`). All critical content is inlined in this spec
(Sections 2, 3, Appendices A–C), so **this file is self-contained**.

> **How to work this spec.** Sections 1–3 are ground truth — read them fully before writing any code.
> Section 4 contains decisions already made by the product owner plus the engineering analysis that
> justifies them — do not re-litigate them; where a decision names an open research task (Section 7),
> produce that research artifact before the phase that depends on it. Section 5 is the prescriptive
> implementation contract. Section 6 is the phased rollout with hard acceptance gates.
> Every phase ships as a feature branch + pull request per the repo workflow; no direct commits to
> `main`.

---

## 1. Mission and current state

### 1.1 Mission

The cockpit already runs a complete, golden-mastered cube engine over in-memory data
(`src/lib/cube/*`). It is missing three things, which this spec adds **without changing any existing
query result**:

1. **A SQL execution backend** for large relational sources (Postgres-backed tables), so data that
   no longer fits one Node.js heap can still be queried through the exact same `CubeQuery` contract.
2. **A pre-aggregation subsystem** (scheduled build of `agg_*` tables, bitmask matching,
   stamp-based invalidation) — the equivalent of Mondrian's `AggTableManager` / `AggStar`
   ("RAG"), designed from the captured behavior of the real eazyBI engine (Section 2.4).
3. **A coding query interface** — a small SQL-like language (CQL, "Cube Query Language") that
   compiles to the existing JSON `CubeQuery` contract and is reachable over **all three ways**
   (UI, OpenAPI `/api/v1/*`, MCP), per the binding repo rule (Section 5.6–5.7).

The reference implementation that this design is based on is **Private eazyBI 9.1.1**: its OLAP
capability is a forked Pentaho Mondrian engine running ROLAP (MDX → generated SQL against a plain
PostgreSQL star schema) with an aggregate-table (RAG) layer, plus a Ruby "eazy_cube" semantic
wrapper. Section 2 dissects that engine from live captures; Section 3 fixes the golden behavior it
demonstrates; Section 5 prescribes how the cockpit reproduces the *good* parts and deliberately
skips the *bad* parts.

### 1.2 Verified current-state inventory

All facts below were verified by direct read of the code on 2026-12-15 (build mode). Do not
re-derive them; cite them.

**The one chain** (CLAUDE.md, binding): source table → column mapping (`definition.ts`) → cube
(`schema.ts`) → columnar `CubeIndex` (`fact-index.ts`, LRU-cached in `live-facts.ts`) → structured
query (`query.ts`) → modular OLAP engine (`axes.ts` → `eval-cell.ts` → `postprocess.ts`,
orchestrated by `engine.ts`) → `table.ts` → `CubeView.tsx`. **Do not add a second way to compute a
number.** This spec adds a second *executor* behind the same contract — the number still comes out
of the one pipeline (Section 5.1 makes the seam explicit).

**Executor boundary (existing):**
```ts
// src/lib/cube/engine.ts
export function executeQuery(
  source: CubeDef,
  data: CubeIndex | readonly CubeFact[],
  q: AnyCubeQuery,
  opts?: { today?: string; maxTupleLookups?: number },
): CubeResult
```
Synchronous, pure, throws `MdxQueryError` (German message) on invalid query or runtime limit
exceeded. `AnyCubeQuery` = `CubeQuery` (v1) | `CubeQueryV2` (`v: 2`); v1 is upgraded in-place by
`upgradeQuery` (`upgrade.ts`) during `prepareCubeQuery` (`query.ts`).

**Limits (single source of truth, `CUBE_LIMITS` in `query.ts`):**

| Limit | v1 | v2 |
|---|---|---|
| measures | 8 | 12 |
| rows dims | 2 | axisDims 4 / totalPlacedDims 8 |
| columns dims | 1 | (included in totalPlacedDims) |
| filters | 8 | 8 |
| filterMembers | 300 | 300 |
| pages | 8 | 8 |
| rowFilters | 8 | 8 |
| calcs | 8 | 12 |
| calculated measures | 8 | 16 |
| calculated members | 16 | 16 |
| memberLabels | 100 | 100 |
| limit | 500 | — |
| maxRows | 1000 | 1000 |
| maxColumnMembers | 40 | maxColumnTuples 80 |
| maxCells | — | 40 000 |
| maxTupleLookups | — | 50 000 |
| maxAstDepth | — | 16 |
| maxSpecLen | 12 000 | 24 000 |

These limits must be enforced **identically** by every executor (they are the DoS ceiling).

**Types (exact):**
- `CubeDef` (`schema.ts:212`): `{ id, label, description, dimensions: CubeDimension[],
  logicalDimensions?: CubeLogicalDimension[], measures: CubeMeasure[], perPerson?: boolean,
  source?: { id, label } }`.
- `CubeMeasure.aggregate?: CubeAggregate` where
  `CubeAggregate = "sum" | "avg" | "min" | "max" | "distinctCount"`; `calculated?: string`
  (expression over other measures, evaluated AFTER row aggregation, never `eval`).
- `CubeDimension`: `key, label, members?, memberLabels?, properties?, from?, group?, kind?
  ("category"|"time"), description?, levels?` (levels on the first level of the group).
- `CubeResult` (`postprocess.ts:128`): `{ cubeId, cubeLabel, columns, columnMeta:
  CubeResultColumn[], rowFields, columnField?, columnFields?, measuresAxis?, rows:
  CubeResultRow[], totals, grandTotal?, show: { totalRow, totalColumn }, hiddenRows,
  hiddenColumns? }`; `CubeResultRow = { key, keys, label, labels, values: (number|null)[],
  total?, calculated?, …v2 hierarchy fields, isOthers? }`;
  `OTHERS_ROW_KEY = "__OTHERS__"`, `OTHERS_ROW_LABEL = "All others"`.
- Time levels (`time.ts`): `TIME_LEVEL_KEYS = ["Jahr","Quartal","Monat","Tag","IsoJahr",
  "IsoWoche","Wochentag","Zeit"]`; hierarchies `default` (Jahr>Quartal>Monat>Tag), `weekly`
  (IsoJahr>IsoWoche>Tag), `weekday` (Wochentag), `legacy_week` (Zeit, hidden);
  9 relative-time presets (`RELATIVE_TIME_IDS`); all calendar arithmetic is pure UTC on ISO day
  strings with injectable `today`.

**Security (existing, binding):** `cubeScope(user, cubeId)` in `resolve.ts` returns
`{ teams: string[] | null } | { error: string }` — `null` = all rows (admin), else the viewer's
allowed team keys; per-person cubes additionally require `canSeePerPersonIn`. Scope is decided on
the server **before** data load; `loadCubeIndex(cubeId, teams)` builds strictly from
scope-filtered rows. Never ship raw facts to the browser — only result grids (or authorized,
mapped drill-through rows).

**Caching (existing):** LRU, max 32 entries, key `${cubeId}:${sortedTeamsScope}`,
invalidation stamp `${def.updatedAt ?? "builtin"}|${table.info.asOf}|${table.info.rowCount}` —
recompute only when the definition or the source changed.

**Sources (existing):** kinds `sample | csv | api` (`definition-store.ts`, `live-facts.ts`);
CSV uploads are capped at **50 000 rows** in `storedSourceSchema` — that cap is the in-memory
path's scale ceiling, and the reason the SQL path exists. The file contains the standing comment:
"PostgreSQL is the place for this once the history store is mandatory (open point)." This spec
resolves that open point: a new source kind `pg` (Section 5.3.1).

**DB access (existing):** `getPool()` / `query(text, params)` / `closePool()` in
`src/lib/db/pool.ts` over `pg` (already a production dependency; `DATABASE_URL` +
`DATABASE_POOL_MAX` from `getConfig()` — all config in `src/lib/config.ts`, never
`process.env` elsewhere).

**HTTP surface (existing):** cube engine under `/api/cubes/*` — `GET /api/cubes`,
`GET /api/cubes/{cubeId}` (→metadata), `…/metadata|dimensions|measures|members|empty`,
`POST /api/cubes/query`, `POST /api/cubes/drillthrough`, plus `POST /api/mdx/execute`.
**There are NO cube endpoints under `/api/v1/*` and NO cube tools in the MCP server** — the
binding "every capability reachable over all three ways" rule is a known current gap for the cube
surface; Phase 3 closes it (Section 5.7). Serialization is shared via `src/lib/cube/api.ts`.

**Report-builder integration (existing):** a builder report is exactly one tag in the report's MDX
body: `<QueryCube cube="eingang" spec='{"measures":["eingang"],"rows":["Zeit"]}' chart="line"
title="…" />` (`src/lib/report/editor/builder/spec.ts`); `parseQuerySpec`/`querySpec` round-trip
the JSON spec; legacy reports with an MDX `query="SELECT …"` attribute still open via `fromMdx`.

**Checks (must keep passing, every phase):** `npm run typecheck`, `npm run lint`, `npm run build`
(for config/route/dep changes), and the cube suite: `npm run builder:check`, `engine:check`,
`cube:check`, `guard:check`, `table:check`, `olap:check`, `olap2:check`, `time:check`,
`dashboard:check`, and the golden master `npm run golden:check` (script `scripts/golden-v1.ts`;
the name `golden:v1` in CLAUDE.md is stale — `golden:check` is the real one).

### 1.3 Binding constraints (from CLAUDE.md — do not break)

1. **One Next.js app** (UI + API + MCP in one process/container), deliberately no front/back
   split — **verbindlich** until the documented split triggers fire. The executor seam added here
   must respect that: the SQL executor runs in-process against `DATABASE_URL`; no new service.
2. **Three ways:** every new read/query capability must be reachable via UI, OpenAPI
   `/api/v1/*` and MCP `/mcp`, through the same shared read-only service with the same
   scope/role checks as the UI.
3. **Risk protocol (verbindlich):** before implementing a function, assess (a) mutates? (b)
   exposes personal data? (c) can leak across teams? (d) runs LLM / costs? Read-only,
   team-scoped, aggregated = LOW, build directly. The pre-agg builder is the only mutating
   capability in this spec: it is admin/token-gated, writes only `agg_*` tables and the registry,
   never touches source data — Section 5.8.2 documents the assessment.
4. **Language:** identifiers, comments, log lines, API error **codes** = English; user-facing
   error **messages** = German (exception: the report editor is fully English).
5. **YAGNI** — build what this spec prescribes; do not add capabilities it does not name.
6. **MDX grammar is frozen** — legacy import via `fromMdx` only, never extended.
7. **Cube/dimension/measure keys stored in reports are immutable** — add new keys, mark old ones
   `hidden`; never rename.
8. **Never write per-cube extraction code** — cubes are data (declarative mappings); the SQL
   compiler works from the mapping, not from per-cube branches.
9. **Workflow:** feature branch `<issue>-<slug>` + PR; direct `main` commits only for trivial
   docs.
10. **Config:** every new environment variable goes into the `src/lib/config.ts` schema **and**
    `.env.example` with a comment.
11. **Logging:** one JSON object per line with an `event` field; never log tokens/secrets.

---

## 2. Knowledge transfer — the real eazyBI engine, dissected

This section is the engineering knowledge the cockpit must inherit. It is extracted from live
captures (MDX fired against eazyBI 9.1.1 on FoodMart, SQL read from the engine's own
`[mondrian.sql]` log) and from the fork diff. Treat every shape below as **proven behavior**, not
illustration.

### 2.1 Architecture in one paragraph

eazyBI's OLAP stack is three layers. **(1) Ruby wrapper** ("eazy_cube"): the HTTP endpoint
`POST /eazy/accounts/<id>/cubes/<name>/query` accepts an array of `{type, …}` hashes — 20 query
types (`pivot_table`, `mdx`, `drill_through`, `drill_through_dimension_level`, `nonempty_pages`,
`validate_calculated_member`, …). The `pivot_table` type is the native UI request: the Ruby layer
rewrites it into an MDX `WITH SET` statement (`set VisibleColumns as '…' … select … from
[Sales] where …`). **(2) Mondrian fork** (Pentaho Mondrian `9.0.0.0-TESTNONE`, pinned base
`a02b30b0fe`, May 2023): parses MDX (CUP/JavaCC), loads the XML star schema (XOM, tag→class
resolution), discovers aggregate tables via JDBC metadata, and generates SQL. **(3) PostgreSQL**:
plain star schema (`sales_fact_1997` + `product`, `product_class`, `time_by_day`, `customer`,
`store`, …) plus `agg_*` aggregate tables. The fork adds ~15 genuine classes (lookup-cube
feature, schedule framework, `ClickHouseDialect`, formatter security hardening, ~78 UDFs) and one
**shadow copy of `RolapAggregator`** in a second jar that wins the classpath (Section 2.6). The
honest framing: this is a maintenance-mode engine whose durable value was the semantic wrapper +
security hardening, not the engine itself — which is exactly why the cockpit can replace it with
something purpose-built.

### 2.2 The ROLAP query pipeline (what happens between MDX and result)

1. **Tuple resolution before fact load.** Any referenced member/level triggers a
   `SqlTupleReader.readTuples` enumeration first (e.g. the slicer `[Time].[Year]` is enumerated
   before the fact query runs).
2. **Cardinality probes.** `SqlStatisticsProvider.getColumnCardinality` runs
   `count(distinct col)` per dimension for the optimizer.
3. **Aggregate match.** `AggregationManager.generateSql` checks each discovered agg table's
   bitmask against the query's requirements → `MATCH:` or `NO MATCH` (Section 2.4).
4. **Fact aggregation — the "money shot".** One `Segment.load` statement per source cube:
   a single `SELECT` with one join per dimension table, `GROUP BY` over every axis level plus
   page/slicer level columns, `SUM(...)` per measure.
5. **Cell evaluation.** `FastBatchingCellReader` with `cellBatchSize=100000`;
   `maxQueryThreads=10`, `maxSqlThreads=30|100`.
6. **MDX-side post-processing** (stays in the engine, never in SQL): `NON EMPTY` pruning,
   `TopCount`/`Filter`/`Order` set functions, calculated members, totals. **This split —
   "SQL does the group-by, the engine does the shaping" — is the core design lesson the cockpit
   inherits** (Section 5.1).

The SQL-statement catalogue the engine emits (all captured live):

| Log tag | Purpose | Cockpit analogue |
|---|---|---|
| `SqlTupleReader.readTuples [[Dim].[Level]]` | enumerate a level's member keys | level enumeration (5.3.2) |
| `SqlMemberSource.getMemberChildren` | children of a member | (not needed — hierarchies are precomputed in `CubeIndex` / derivable in SQL) |
| `SqlMemberSource.getLevelMemberCount` | `count(*)` of a level | (not needed) |
| `SqlStatisticsProvider.getColumnCardinality` | `count(distinct col)` | (not needed — limits are static) |
| `Segment.load` | **the fact-table aggregation** | the SQL executor's core statement (5.3.3) |

### 2.3 Captured SQL shapes (the compiler's reference patterns)

**S1 — Level enumeration** (member keys of one level, with NULLS-LAST ordering).
**[v1.2] Do NOT reproduce this ordering.** eazyBI orders members by key; the cockpit's memory
engine does not: its canonical member order is *schema `fixedMembers` first, then the remaining
members in order of first appearance in the day-sorted event list, `(none)` last*
(`fact-index.ts:822-855`). The SQL path must produce that order (8.1 E4), not `ORDER BY key`:
```sql
select "time_by_day"."the_year" as "c0"
from "time_by_day" as "time_by_day"
group by "time_by_day"."the_year"
order by CASE WHEN "time_by_day"."the_year" IS NULL THEN 1 ELSE 0 END, "time_by_day"."the_year" ASC
-- -> 2 rows (1997, 1998)
```

**S2 — Fact aggregation (`Segment.load`)** — MDX
`SELECT {[Measures].[Store Sales], [Measures].[Unit Sales]} ON COLUMNS,
{[Products].[Product Family].Members} ON ROWS FROM [Sales] WHERE [Time].[Year].[1997]`
generated:
```sql
select "product_class"."product_family" as "c0",
       "time_by_day"."the_year"        as "c1",
       sum("sales_fact_1997"."unit_sales")  as "m0",
       sum("sales_fact_1997"."store_sales") as "m1"
from   "sales_fact_1997" as "sales_fact_1997",
       "product"         as "product",
       "product_class"   as "product_class",
       "time_by_day"     as "time_by_day"
where  "sales_fact_1997"."product_id" = "product"."product_id"
  and  "product"."product_class_id"   = "product_class"."product_class_id"
  and  "sales_fact_1997"."time_id"    = "time_by_day"."time_id"
  and  "time_by_day"."the_year"       = 1997        -- slicer becomes a WHERE predicate
group by "product_class"."product_family", "time_by_day"."the_year"
```
**Pattern law (verified across all captures):** each non-measure axis level contributes one
`GROUP BY` column; each page/slicer member becomes one extra `AND <col> = <value>` predicate
(string values quoted literals — in our implementation always a `$n` parameter); each measure
becomes one `sum(col)` (or the matching aggregate) expression. eazyBI uses legacy comma joins;
the cockpit uses ANSI `JOIN` (same semantics, cleaner, and required for the `LEFT JOIN` showEmpty
case in 5.3.4).

**S3 — String slicer** (identical shape, string literal):
```sql
… and "product_class"."product_family" = 'Bakery'   -- slicer on a string level
```

**S4 — Virtual cube (Finding B).** A virtual cube fans out to **one `Segment.load` per source
cube** (two fact tables, e.g. `sales_fact_1997` + `inventory_fact_1997`), executed in parallel
and merged per shared-axis tuple. Consequence for the cockpit: a cube is always single-fact;
the "virtual cube" pattern is unnecessary because the cockpit's cube definition is already the
semantic layer (one mapping, one fact view). If a future cube needs two fact tables, that is a
contract change → a new executor id, not a fork of this design.

**S5 — Drill-through** (`drill_through` type) — two-stage: (1) a trivial pivot resolves the cell,
(2) a **flat, non-aggregated** fact-row `SELECT` (no `GROUP BY`, no `SUM`), cell context as
`WHERE`, `max_rows` capped, `return` selecting which dimension attributes are emitted (level-key
columns get a `(Key)` alias suffix), and — notable — the drill path joins dimensions with
`LEFT OUTER JOIN` where the aggregation path inner-joins:
```sql
select "product_class"."product_family" as "Product Family",
       "product"."product_name"         as "Product Name",
       "time_by_day"."the_year"         as "Year",
       …,
       "sales_fact_1997"."store_sales"  as "Store Sales"
from "sales_fact_1997" as "sales_fact_1997"
  left outer join "customer" as "customer"
    on ("sales_fact_1997"."customer_id" = "customer"."customer_id"),
  "product" as "product", "product_class" as "product_class",
  "time_by_day" as "time_by_day"
where … and "product_class"."product_family" = 'Bakery'
  and "time_by_day"."the_year" = 1997
order by "product_class"."product_family" ASC, …
```

**S6 — Aggregate-table SQL** (RAG MATCH / NO MATCH): see Section 2.4.4–2.4.5 and Appendix A.3.

### 2.4 The RAG (aggregate-table) subsystem — captured end-to-end

**What it is.** ROLAP pre-aggregation: a materialized `agg_*` table holds the fact table
pre-grouped by a chosen set of dimension levels and pre-aggregated measures, plus a
`COUNT(*)`-per-group column. At query time the engine decides per query whether the agg table
covers *everything the query needs* (bitmask super-set match) and, if so, runs the same
GROUP BY shape against the small agg table **with no joins**; otherwise it falls back to the fact
table (never an error, never a wrong answer).

**2.4.1 Pipeline anatomy (every stage proven live).**

```
schema block (agg_name/agg_measure/agg_level/agg_fact_count/agg_foreign_key)
 └─ XML <AggName> nested in <Table> → Java parse (XOM tag→class)
     └─ AggTableManager.initialize: JDBC DatabaseMetaData.getTables(catalog, schema, "%",
        {"TABLE","VIEW"}) → per candidate DB table:
           ExplicitRules (matches <AggName name=> / <AggPattern>; rules at cube level)
           + DefaultRules fallback (agg_<fact> prefix)
           → TableDef.validate(name rules) → columnsOK(level/measure/FK recognition)
           → approxRowCount → AggStar.makeAggStar (kept only if size > 0)
Query time:
     UseAggregates gate → AggStar.superSetMatch(queryBitKey, aggBitKey)
       → "MATCH:" / "NO MATCH" log + agg-table or fact-table SQL
```
Failure handling: every validation problem routes to a `msgRecorder` WARN; with aggregates
enabled a malformed block fails **loudly at schema load** (HTTP 500 "Too many errors, '5', while
loading/reloading aggregates."). **Lesson: validate agg declarations loudly at build time, never
degrade silently at query time.**

**2.4.2 The working aggregate table (live DDL, FoodMart):**
```sql
CREATE TABLE agg_sales_rag AS
SELECT pc.product_family, p.brand_name, p.product_name,
       t.the_year, t.quarter, t.month_of_year, t.day_of_month,
       SUM(s.unit_sales) AS unit_sales, SUM(s.store_sales) AS store_sales,
       SUM(s.store_cost) AS store_cost, COUNT(*) AS agg_fact_count
FROM sales_fact_1997 s
JOIN product p        ON s.product_id     = p.product_id
JOIN product_class pc ON p.product_class_id = pc.product_class_id
JOIN time_by_day t    ON s.time_id        = t.time_id
GROUP BY pc.product_family, p.brand_name, p.product_name,
         t.the_year, t.quarter, t.month_of_year, t.day_of_month;
-- 7,373 rows; sum(store_sales) = 553,390.66 — exactly matches the fact table
```
Schema block that activates it (eazyBI DSL; the cockpit equivalent is Section 5.8.1):
```ruby
table 'sales_fact_1997' do
  agg_name 'agg_sales_rag' do
    agg_fact_count column: 'agg_fact_count'
    agg_measure '[Measures].[Unit Sales]',  column: 'unit_sales'
    agg_measure '[Measures].[Store Sales]', column: 'store_sales'
    agg_measure '[Measures].[Store Cost]',  column: 'store_cost'
    agg_level '[Products].[Product Family]', column: 'product_family'
    agg_level '[Products].[Brand Name]',      column: 'brand_name'
    agg_level '[Products].[Product Name]',    column: 'product_name'
    agg_level '[Time].[Year]',    column: 'the_year'
    agg_level '[Time].[Quarter]', column: 'quarter'
    agg_level '[Time].[Month]',   column: 'month_of_year'
    agg_level '[Time].[Day]',     column: 'day_of_month'
  end
end
```

**2.4.3 Validation rules (learned via 500-probes — reproduce all of them):**
1. **Level name must be the full level unique name** `[usage hierarchy].[level]` (e.g.
   `[Products].[Product Family]`); a bare dimension name → `BadLevelNameFormat` at load.
   Cockpit analogue: the agg declaration names **dimension key + level key**
   (`dimKey:levelKey`); anything else is a build-time error.
2. **Measure name must be** `[Measures].[measure name]`; violations → `BadMeasureNameFormat`.
   Cockpit analogue: a measure key; build-time error.
3. **Collapsed-level continuity:** a level included in the aggregate requires **all its parent
   levels** of the same hierarchy to be present (a lone leaf level needs `collapsed=false`, which
   the eazyBI DSL does not even expose). The cockpit builder enforces this automatically by
   expanding each requested level to its full ancestor chain.
4. **Level column = the level's key column** (in FoodMart the level keys are text columns —
   `Day` → `day_of_month` — so the agg table **denormalizes** the key columns; no surrogate
   keys). Cockpit analogue: the builder selects the mapping's key column per level.
5. **Missing star FKs are not errors** — a dimension without key columns in the agg is simply
   *uncovered* (its bit stays 0); queries needing it fall back to the fact table.
6. **`agg_fact_count` is mandatory** for row-count measures and for correct AVERAGE over
   pre-aggregated groups.

**2.4.4 MATCH (captured) — the identical pivot now runs against the agg table:**
```
[mondrian.rolap.agg.AggregationManager] MATCH: sales_fact_1997
   foreign=0x…000000001001        (bits: Product Family=1, Brand Name=2, Product Name=4, …)
   measure=0x…0100000000000
   aggstar=0x…111000001111111
   AggStar=agg_sales_rag
generateSqlQuery: sql=select "agg_sales_rag"."product_family" as "c0",
  "agg_sales_rag"."the_year" as "c1",
  sum("agg_sales_rag"."store_sales") as "m0"
  from "agg_sales_rag" as "agg_sales_rag"
  where "agg_sales_rag"."the_year" = 1997
  group by "agg_sales_rag"."product_family", "agg_sales_rag"."the_year"
-- 5 rows, exec+fetch 3 ms (vs. the joined fact SQL of S2 for the same MDX)
```
**No joins** — the aggregate replaces the whole star join. The GROUP BY/WHERE shape is byte-for-
byte the S2 pattern, just with one flat table.

**2.4.5 NO MATCH (captured negative control).** Same request with `Customers` on the rows axis:
`NO MATCH : sales_fact_1997` with `Agg Stars=[ agg_sales_rag ]` (agg is *known* but not usable —
Customers is uncovered) → the fact table + `customer` join runs instead, returning the correct
553,390.66. **The fallback is silent and total: the query result is identical either way.**

**2.4.6 Bitmask matching (the exact rule to implement).** Each covered level and each covered
measure gets one bit in a large integer (the captured `AggStar` is a 64+ bit `BigInteger`-style
hex). An aggregate is usable for a query **iff every bit the query needs is set in the agg**
(`superSetMatch`): query needs = all level keys on axes + pages + in filters, plus every
requested measure's bit. Any missing bit → fact-table fallback, no error, no partial use
(eazyBI never merges one measure from the agg and another from the fact table).

**2.4.7 Enablement gating (Finding C — corrected, important).** `mondrian.rolap.aggregates.Use`
and `.Read` default to **`false` in upstream Mondrian at every tag `1.0.0-R` → `11.1.0.0-500`
and in the eazyBI fork** — stock behavior, *not* an eazyBI deviation. With the default, the
manager silently skips aggregate loading, every query logs `NO MATCH`, and `<AggName>` blocks are
inert configuration. Enabling is one property: `"mondrian.rolap.aggregates.Use" = true`.
**Cockpit consequence:** the pre-agg subsystem is explicitly gated and explicitly configured
per cube (an agg table is *used* only when the cube's definition declares it, it built cleanly,
and its stamp matches — Section 5.8.3). No hidden auto-discovery of `agg_*` tables in the
database (that is Mondrian's `DefaultRules` prefix-matching; we do not replicate it — see
2.8 catalog).

### 2.5 Runtime property set — the security/limits template (adopt/reject decisions)

eazyBI's initializer hardcodes this Mondrian property set (fork diff §4.4). Each row: the
property, what it does, and the binding cockpit decision.

| eazyBI property (value) | Purpose | Cockpit decision |
|---|---|---|
| `mondrian.rolap.ignoreInvalidMembers=true`, `…DuringQuery=true` | unknown member → hierarchy's null member, **silently** | **REJECT.** Unknown member/measure/level → hard error (English code, German message). The silent-null behavior is Finding A's root enabler (Section 2.8). |
| `rolap.queryTimeout=60` (toml: `queryTimeout=300`) | per-query wall clock | **ADOPT:** `CUBE_SQL_TIMEOUT_MS`, default 30 000, `statement_timeout` per statement (5.9). |
| `result.limit=0` | unlimited result rows | **REJECT.** Hard caps from `CUBE_LIMITS` (`maxRows` 1000, `maxCells` 40 000). |
| `rolap.maxQueryThreads=10`, `maxSqlThreads=30\|100` | engine-side concurrency | **ADOPT in spirit:** single Node process; concurrency = `DATABASE_POOL_MAX`; the in-flight SQL executor query count is bounded by the pool, plus one concurrent pre-agg build per cube (5.8.2). |
| `rolap.agg.SegmentCacheManager.actorThreads=1\|10` | background agg rebuild workers | **ADOPT in spirit:** pre-agg builds run on demand + schedule, serialized per cube, in-process (no worker pool — YAGNI). |
| `rolap.cellBatchSize=100000` | cell-batch size for the batching reader | **ADOPT in spirit:** the SQL executor streams result rows in batches of 100 000 when materializing the grid (5.3.3). |
| `rolap.EnableInMemoryRollup=false` | in-memory rollup of fetched cells | **REJECT** (we post-process in app memory anyway, bounded by `maxCells`). |
| `rolap.compareSiblingsByOrderKey=true` | sibling ordering by order key | **ADOPT:** member order in SQL enumeration = the memory engine's member order (`fixedMembers` / level `members` list, then first appearance in day-sorted events, `(none)` last — **[v1.2]** see 8.1 E4 for how SQL reproduces "first appearance"); the parity harness enforces it (3.4). |
| `rolap.evaluate.MaxEvalDepth=20` | expression evaluation depth cap | **ADOPT:** `CUBE_LIMITS.v2.maxAstDepth = 16` already bounds this for calculated measures (kept). |
| `olap.cellFormatter.allowedClasses="com.eazybi.mondrian.formatter.*"`, `cellFormatter.scriptEnabled=false` | whitelist dynamic formatter classes; disable script formatters (RCE hardening) | **ADOPT by construction:** the cockpit has no dynamic class loading at all — `cellFormats` are CSS-theme tokens only (already true); no analogue needed, and this is the model to keep extending (no new dynamic-code surface). |
| `olap.elements.NeedDimensionPrefix=true` | `[Dim].[Member]` must name the dimension | **ADOPT in spirit:** CQL identifiers resolve against the cube schema; ambiguity is a hard error. |
| `olap.fun.skipJavaFunDefs="Now,Date"`, `native.ExpandNonNative=true`, `util.memoryMonitor.enable=true`, `jdbcDrivers=""`, `rolap.hierarchizeMaxLevelMembers=100000` | assorted engine tuning | **NOT NEEDED** (no MDX function table in the cockpit). `hierarchizeMaxLevelMembers` analogue: level enumeration capped at `CUBE_LIMITS.filterMembers` (300) for pickers. |

### 2.6 Shadow `RolapAggregator` — eazyBI's live semantic overrides (do NOT replicate)

Both eazyBI jars define `mondrian.rolap.RolapAggregator`. A **live probe** (temporary
`distinct-count` measure + `[mondrian.sql]` DEBUG, both reverted; evidence
`eazybi_reverse\setup\slice_shadowprobe.log`) proved the **extensions jar's shadow copy wins the
classpath**, so these are the *actual running* eazyBI semantics:

| Aspect | Upstream base | eazyBI shadow (LIVE) |
|---|---|---|
| MAX sentinel | `Double.NEGATIVE_INFINITY` | `Double.MIN_VALUE` |
| COUNT DISTINCT SQL | `count(distinct X)` | `nullif(coalesce(count(distinct X), 0), 0)` |
| Ctor visibility | `protected` | `public` |
| Extra nested aggs | — | `AvgFromAvg`, `AvgFromSum`, `SumFromAvg`, `BaseAggor` |

Captured live SQL for a distinct-count measure:
```sql
select "time_by_day"."the_year" as "c0",
  nullif(coalesce(count(distinct "sales_fact_1997"."store_sales"), 0), 0) as "m0"
from "sales_fact_1997" as "sales_fact_1997", "time_by_day" as "time_by_day"
where "sales_fact_1997"."time_id" = "time_by_day"."time_id"
  and "time_by_day"."the_year" = 1997
group by "time_by_day"."the_year"
```

**Consequences and the binding cockpit decisions:**
1. **COUNT DISTINCT over an empty set returns `NULL` in eazyBI, not 0.** **[v1.2 corrected —
   the v1.1 text claimed the opposite]** The cockpit's memory engine *also* yields an empty
   cell here: `readAggValue` (`eval-cell.ts:108-130`) returns `null` when the distinct set is
   empty and `null` for every numeric aggregate with zero contributing facts. So on this one
   point eazyBI's `nullif(coalesce(count(distinct X), 0), 0)` wrapper is exactly the cockpit
   semantics, and any SQL path must render it the same way (8.1 E2). What the cockpit does *not*
   replicate is the mechanism (a shadowed class) — the rule is explicit in the measure table (5.3.8).
2. **MAX over an all-negative set returns `NULL` in eazyBI** (sentinel collision). The cockpit
   does NOT replicate this: `max` returns the true maximum. Same for `min` (the shadow only
   breaks MAX, but we pin both to correct behavior in golden vectors).
3. **AVERAGE across pre-aggregated groups** needs the `avg = SUM(m) / COUNT(*)` reconstruction
   from the per-group fact count. eazyBI built dedicated `AvgFromAvg/AvgFromSum/SumFromAvg`
   strategies; the cockpit uses the standard reconstruction with the mandatory
   `agg_fact_count` column (5.8.1) — simpler, correct, and the `BaseAggor` machinery is not
   needed (YAGNI).

### 2.7 Security model — eazyBI vs. cockpit mapping

| Concern | eazyBI | Cockpit (existing, must stay) |
|---|---|---|
| Row scoping | per-account schema + account-bound connection pool | `cubeScope(user, cubeId)` → `teams` → applied **inside the SQL** as `WHERE team_col IN ($…)` (5.3.5) and in the in-memory filter (existing). Same invariant: scope decided server-side before any data load; caches keyed per scope. |
| Per-person data | schema-level visibility + report-specific calculated members (`DESCRIPTION = "report_specific=true"`, fork quirk) | `perPerson` cubes gated on `canSeePerPersonIn`; per-person rows never leave the server except via authorized drill-through (5.5). |
| Credentials | session cookie + CSRF; no API tokens in this build | PATs (`tokens` table, SHA-256 hash, scope intersection, refreshed per request) + signed session cookies; the SQL path reuses exactly these — no new credential type. |
| SQL injection surface | n/a (engine-generated SQL) | 5.9.1 (whitelisted identifiers, parameterized values, no DML from the query path). |
| Code execution | UDFs (`com.eazybi.mondrian.udf.*`, ~78 functions) + cell formatters (hardened to an allow-list) | **None.** No UDF surface, no formatter classes, no `eval`. Calculated measures are a bounded expression grammar (`expr.ts`, AST depth 16). The UDF catalogue (Appendix C.2) is reference for what *not* to build. |
| Limits | property set (2.5) | `CUBE_LIMITS` (1.2), enforced identically by every executor. |

### 2.8 The "do not replicate" catalogue

Finding A and fork quirks 1–19, all live-verified, each with the binding cockpit behavior.
When in doubt about a behavior, the rule is: **if eazyBI does it silently, we do it loudly.**

| # | eazyBI behavior | Cockpit binding behavior |
|---|---|---|
| A | **Quoted member names silently resolve to the NULL member** (`["1997"]` ≠ `1997`): the fork's `stripQuotes` keeps inner double quotes; under `ignoreInvalidMembers=true` the failed match returns the hierarchy null member → all-null results, `where [Time].[#null]`. | Unknown/misspelled member, measure, dimension or level key → **hard error** (`E_UNKNOWN_MEMBER` / `E_UNKNOWN_MEASURE` / `E_UNKNOWN_LEVEL`) with German message. Never an empty result. |
| 1 | (same as A) | (same as A) |
| 2 | `UseAggregates`/`ReadAggregates` default `false` (upstream behavior) — agg blocks inert until explicitly enabled | Agg tables used only when declared + built + stamp-matched (5.8.3); no silent auto-discovery of stray `agg_*` tables. |
| 3 | **Unparse omits intermediate levels** (`[Products].[Product Family].[Bakery]` renders back as `[Products].[Bakery]`), corrupting `full_name` string matching | Result member keys/labels come from the cube schema (stable keys), never from re-parsing a rendered string. |
| 4 | `nonempty_pages` exact-name intersection misses → falls back to `page_results.first` | Page options are computed (cascading, schema-validated), never string-intersected. |
| 5 | Bare `{[Level]}` set literal → HTTP 500 | Level references in CQL are schema-validated identifiers; no free-form set syntax exists. |
| 6 | `drill_through.return` must be an array of member full names (bare string → 500 `EmptyStackException`; non-cube hierarchy → 500) | Drill-through `return` is a list of **schema keys**, validated in the shared service; invalid key → 400 with error code, never a 500. |
| 7 | Report-specific calculated members get `DESCRIPTION = "report_specific=true"` appended by the fork | Report-specific calculated measures already exist as data (`calculated` in the query spec) — no metadata side-channel. |
| 8 | Nokogiri silently strips a trailing underscore from generated tag names (DSL relies on it) | Not applicable (no XML generation). |
| 9 | **Strict agg name formats** (`[hierarchy].[level]` / `[Measures].[name]`); violations fail load loudly | Adopted loudly: build-time validation of the agg declaration (5.8.1 rule set). |
| 10 | `generated_olap_schema` fallback exists alongside the custom schema | Single definition source (`definition-store`); no shadow schema path. |
| 11 | log4j hierarchy gotcha: `mondrian.rolap.agg=DEBUG` does not cover sibling `aggmatcher.*` | Structured JSON logs with explicit `event` names; no logger-hierarchy assumptions. |
| 12 | **AggStar bitmask matching** (super-set match; uncovered dimension → silent fact fallback, no error) | **ADOPTED** (it is correct): identical super-set match (5.8.3), logged as `event: "cube.sql.route"` with `MATCH`/`NO MATCH`. |
| 13 | `pages` is a dead whitelisted type → 500 Rails error | Every exposed capability must work; dead endpoints are removed, not kept. |
| 14 | `drill_through_dimension_level` without `level` → Ruby `NoMethodError` 500 | Required parameters are validated at the API boundary (zod) → 400, never 500. |
| 15 | `level_members` is metadata-only and **silently returns `[]`** for a missing dimension/level | Missing dimension/level → hard error at validation. |
| 16 | `all_levels_properties` returns only levels that have properties (property-less cube → empty) | Member properties come from the mapping (`properties`); absence is explicit in metadata, not a filtered list. |
| 17 | `hidden_dimensions` is pure schema metadata | Same (metadata from the definition). |
| 18 | **Drill-across mechanics**: a dimension with `drilled_into_from` is skipped from its own axis; its contribution arrives only via `CrossJoin(<measure>, …)` wrapping of the same-axis Measures dimension; same-hierarchy `(member, $hidden_all_member)` tuples → 500 `DupHierarchiesInTuple` | The cockpit has native drill operations in the v2 query contract (`hierarchy.ts`: `toggleExpand`, `expandAll`, `drillIntoLevel`, v2 `drillDown/Up/Across`) — a data structure, not a MDX string trick. The SQL executor compiles the resulting prepared query; it never sees drill-across internals. |
| 19 | `mondrian.mdx` log = parsed, canonicalized MDX (names expanded to full ancestor paths, wrappers dropped) — the raw request is not what executed | Query logs carry the **prepared** `CubeQuery` (canonical form) plus the rendered SQL — one JSON line, `event: "cube.sql.execute"`. |

### 2.9 What the fork proves (strategic direction)

- The fork's own **added** `ClickHouseDialect` (and slimmed schedule framework, lookup-cube
  feature) shows the industry direction is *SQL-first, warehouse-backed* OLAP — not a reason for
  the cockpit to adopt ClickHouse (Section 4.2), but confirmation that ROLAP-over-SQL is the
  durable architecture, and that a **semantic layer over a SQL fact model** (exactly the
  cockpit's `CubeDef` → fact-view design) is the right abstraction.
- The fork's **hardened core** is small: formatter allow-listing, skip-functions, lookup-cube.
  Everything else (3,700+ classes) is unmodified upstream. The replacement target's *engine* is
  a commodity; its *wrapper* (query types, axis modifiers, drill-across, security) is the
  semantic the cockpit already has in `CubeQuery` v2.

---

## 3. Golden behavior contract

The contract has two layers. **Layer 1 (existing, untouchable):** the cockpit's golden masters
(`npm run golden:check`, `scripts/golden-v1.ts`) — v1 query results must stay **byte-for-byte**
identical after every phase. **Layer 2 (new, this spec):** the FoodMart golden vectors below,
which pin the *semantic* behavior the SQL executor and the pre-agg subsystem must reproduce, and
the MDX→SQL reference pairs that define what "same query, same SQL shape" means.

### 3.1 The FoodMart golden vectors (reference dataset)

Reference: the eazyBI FoodMart `Sales` cube over `sales_fact_1997` (all 1997 fact data).
All values below are the verified live results of the real engine (2026-12-15 clean-state
verification; also used as the capture harness's smoke check).

| Vector | Query (semantic) | Expected (Store Sales) |
|---|---|---|
| G1 | Grand total, 1997 | **553,390.66** |
| G2 | By Product Family, 1997 | Bakery **109,564.07** · Dairy **109,153.69** · Meat **106,751.79** · Grocery **114,306.08** · Produce **113,615.03** (sums exactly to G1) |
| G3 | Unit Sales for Bakery, 1997 | **12,328** (alongside G2's 109,564.07 — pins the two-measure column layout) |
| G4 | Bakery by month, 1997 | 12 month rows, Jan **10,146.92** … Dec **8,735.47**; row sum = 109,564.07 (= G2 Bakery) |
| G5 | Top-2 Product Families + "All others", 1997 | Bakery, Dairy on top; `All others` = **325,469.55** (captured response of the `extreme` request; the harness regenerates the exact set from the fixture — see 3.3) |
| G6 | Slicer on string level: Product Family = Bakery, by quarter, 1997 | 4 quarter rows summing to 109,564.07 |
| G7 | NO-MATCH control: Customers.[USA] on rows, 1997 | single value **553,390.66** (USA is the only country with fact data) — identical result with and without the agg table active |
| G8 | Empty-set semantics (2.6) — **[v1.2 corrected]** | every aggregate over **no** facts = **`null`** (empty cell), including `distinctCount` and row counts — the memory engine's rule (`eval-cell.ts:108-130`); a real sum of `0` stays `0`; `max` over an all-negative measure = the true negative maximum (eazyBI: NULL) |

**Rule:** the harness does not hard-code these numbers as its only oracle. It loads the fixture
(3.3), computes each vector with (a) the memory executor and (b) an independent hand-written
reference SQL, and additionally asserts the pinned literals above as smoke checks. A mismatch
against *any* of the three sources fails the phase.

### 3.2 Captured MDX→SQL pairs (the compiler's behavioral reference)

The pairs below are the executable specification of the compiler's SQL shapes. Each states: the
semantic query, the exact SQL the reference engine produced (Appendix A has the full versions),
and the invariants the cockpit compiler must preserve. Invariants common to all (from 2.3):
axis levels → `GROUP BY` columns; page/slicer members → `WHERE <levelExpr> = $n` (one per
member); measures → one aggregate expression each; **[v1.2]** row order = the memory engine's
canonical member order per row level (`fixedMembers` → first appearance in day-sorted events →
`(none)` last; time levels ascending — see 8.1 E4); one statement per cube (no parallel
statements — the cockpit cube is single-fact, 2.3/S4).

| Ref | Semantic query | Invariants (beyond the common law) |
|---|---|---|
| P1 | Measures × Product Family, page Year=1997 | in the capture the page level (`the_year`) appears in BOTH `GROUP BY` and `WHERE` (S2). **[v1.2 corrected]** A column fixed to a constant by `WHERE` is constant over all result rows, so including it in `GROUP BY` is semantically neutral and *not* a correctness requirement (consistent with Mondrian segment-cache behavior; etiology not independently verified) — the binding rule is in 5.3.3 (8.1 E1). |
| P2 | Time axis (Year children) × Store Sales, page Customers=USA | children of a member = enumeration of the level under `WHERE parent_level = value` (S1 shape); the page predicate on another dimension joins that dimension's table (S2 shape). |
| P3 | Store Sales × Year children, pages Product Family=Bakery, Year=1997 | multiple page members on different dimensions = multiple independent `AND` predicates (S3 shape). |
| P4 | `drill_through` cell (Bakery, 1997) | flat `SELECT`, no `GROUP BY`/`SUM`, `LEFT OUTER JOIN` for drill-able dimensions, `LIMIT` cap (S5). |
| P5 | RAG MATCH (G2 with agg active) | single flat table, same GROUP BY/WHERE shape, no joins (2.4.4). |
| P6 | RAG NO MATCH (G7) | byte-identical result to P1-shape fact SQL (2.4.5). |

### 3.3 The parity fixtures

1. **`fixtures/golden/foodmart/`** — the FoodMart star schema as PostgreSQL-loadable SQL
   (`product`, `product_class`, `customer`, `time_by_day`, `sales_fact_1997`, …) plus the
   cockpit `CubeDef` mapping (`fixtures/golden/foodmart/cube.json`) that maps it to a
   `FoodMart` cube (dimensions Products/Time/Customers, measures `store_sales`, `unit_sales`,
   `store_cost`). Generated once from the verified eazyBI `foodmart` database; committed to the
   repo (it is small — the full fact table). This fixture makes G1–G8 runnable locally with
   `DATABASE_URL` pointing at any test Postgres.
2. **`fixtures/synth/`** — a deterministic generator (`scripts/gen-synth.ts`, fixed seed)
   producing a 10-dimension × 6-measure star at 250 k / 1 M / 5 M fact rows (5 M is opt-in via
   `PARITY_BIG=1`). The generator is part of the harness: every run reproduces identical data.
3. **Vector list** — `fixtures/vectors.json`: an ordered array of prepared queries
   (`CubeQueryV2` objects) covering: totals; 1–2 row dims; column dim (cross table); pages;
   string/number/date filters; `timeFilter` (each of the 9 relative presets + exact days);
   `top`/`limit`/`sort`; `showEmpty: true`; `distinctCount`, `avg`, `min`, `max` measures;
   calculated measures (post-aggregation formulas); `(none)` members; per-person scoping
   (two scopes over the same data).

### 3.4 Parity rules and tolerances

- **Labels and structure: exact.** Row keys, labels, column order, hierarchy fields,
  `isOthers`, `show` flags — byte-compare.
- **Numbers:** integer-valued measures → exact equality. Decimal measures → compare at the
  measure's `decimals` **and** raw values with relative error ≤ 1e-9 (float summation order
  differs between in-memory and SQL; the tolerance is there, the 1e-9 keeps it honest).
- **Order:** row order must match the memory engine's deterministic order (dimension order /
  measure-sort); SQL `ORDER BY` is specified per case in 5.3.2/5.3.3.
- **Errors:** a vector that errors in one executor and succeeds in the other fails; two executors
  erroring with different codes fails (same semantic query → same error code).
- **Scope:** every vector runs under every scope (all-teams, each team, per-person allowed /
  denied) — scope leakage is a parity failure by construction (the in-memory engine is the
  oracle for what each scope may see).

---

## 4. Decision framework and verdicts

The product owner posed three open questions. Each has a **verdict** (binding working basis) and
the analysis behind it. A verdict may only be overturned by the owner, on written counter-
evidence (for the coding interface, that evidence is the research artifact of 7.1).

### 4.1 Extend the existing engine or build a new one?

**Question (owner):** "evaluate both options … perhaps we could extend ours and build a new one
separately to compare?"

**Verdict: one engine, one pluggable-executor seam. Do NOT build two engines in parallel.**
The "comparison" the owner wants becomes a **parity + benchmark harness** (Section 5.10) that
any executor must pass — golden vectors + a large synthetic dataset — instead of a second code-
base. A genuinely new engine would only pay off if the *contract* (what a query is, what a
result is) changes; in that case the change lands in the thin **SQL facade** layer (5.6), not in
a parallel engine.

**Analysis.**
1. The existing engine is not the weak part. Its value is the semantic model (`CubeDef`,
   hierarchies, calculated measures, `(none)`/`All` semantics, post-processing: Top-N "All
   others", totals with formula re-evaluation, cell formats) and the security chain
   (`cubeScope` → scoped data → grid only). A "new engine" would re-implement all of this to
   reach feature parity — i.e. it *is* a rewrite with two months of divergence risk before it
   can be compared.
2. The actual gap is one thing: **where the aggregation happens** (Node heap vs. SQL engine).
   That is precisely the seam Mondrian itself exposes — `Segment.load` is a swappable SQL
   generator inside an otherwise fixed pipeline, and the RAG layer swaps *which table* that
   statement hits (2.2, 2.4). The eazyBI reference proves the architecture: the engine above the
   SQL is stable; the SQL below it is pluggable.
3. Cost: one seam + one new executor module (Section 5.1) vs. two engines × every future
   feature × parity maintenance. YAGNI picks the seam.
4. The comparison question stays answerable forever: the harness (5.10) can run *any* future
   executor (DuckDB, ClickHouse, a rewritten core) against the golden contract without touching
   the UI, the API, or the reports.

**Consequence:** `executeQuery` stays the public entry; the pipeline's stages 3–5b (axis
resolution, cell evaluation) are executor-specific, while stages 1 (prepare/validate), 5c–8
(post-processing shaping) and 0 (security scope) are shared. Section 5.1 makes this the
`CubeExecutor` interface.

### 4.2 Which execution paths — in-memory, ClickHouse, or something else? **[v2.0 updated]**

**Owner context (2026-12-15):** The cockpit is a **white-label commercial analytics product** deployed as a dedicated single-tenant server stack per customer (Docker Compose: Next.js app + PostgreSQL + ClickHouse), starting with TiDi support tickets and expanding to replace eazyBI company-wide across large datasets. Running a dedicated OLAP container alongside Postgres is explicitly approved; open-source permissive licensing is a priority.

**Verdict [v2.0]: two execution paths behind the Grid Seam (D1a) — In-Memory JS for small sources (≤ 50k rows, dev/demo/sample/small CSV) and ClickHouse (Apache 2.0, HTTP client `@clickhouse/client`) for large analytical sources (50k → 1B+ rows). Mondrian-style RAG pre-aggregation (Section 5.8) is ELIMINATED.**

**Decision matrix (binding routing rules, implemented in 5.1.3):**

| Source profile | Executor | Why |
|---|---|---|
| `sample` / small `csv` / `api` (≤ 50 000 rows) | **memory** (unchanged) | Sub-ms UX, zero external DB needed for dev/demo, serves as the permanent golden parity oracle (`npm run golden:check`). |
| `clickhouse` (tabular table/view in `CLICKHOUSE_URL`) — any size | **clickhouse** | Columnar, vectorized execution; sub-second `GROUP BY`, `uniqExact` (`distinctCount`), and `GROUPING SETS` across 10M–1B+ rows with zero per-customer DBA tuning and zero custom pre-agg tables. |
| Large CSV uploads (> 50 k rows) | **clickhouse** (streamed on import, Phase 2) | Streamed straight into a ClickHouse table; lifts the 50k cap without loading raw rows into Node.js memory. |

**Why ClickHouse over alternatives (v2.0 owner review):**
- **vs. Postgres ROLAP + RAG (v1.4 baseline):** Local PG 16 benchmarks (`docs/research/tabular-execution-approach.md`) showed `count(distinct)` hitting 11–25s at 10M rows and additive scans hitting 5.5s at 100M rows, requiring `CREATE STATISTICS` tuning and manual `agg_*` rollups. Unacceptable DBA burden for a white-label product sold to customers.
- **vs. DuckDB (+ Parquet / DuckLake, MIT):** Strong #2 (foundation-governed MIT, lowest RAM footprint, clean SQL `MERGE`), but designed as an embedded single-writer engine with weaker multi-user CPU governance; DuckLake concurrent-write maturity is still young (mid-2025). Remains a clean future pluggable executor behind the Grid Seam if an ultra-low-RAM tier is ever needed.
- **vs. Apache Doris / StarRocks (Apache 2.0, ASF / LF):** Best-in-class instant `UPSERT` (Primary Key / Merge-on-Write), but requires both Java `FE` + C++ `BE` daemons (~4–8 GB idle RAM) per white-label customer instance — heavier than a single ClickHouse container.
- **vs. Mondrian / TimescaleDB / Cube.dev:** Rejected (Mondrian dead + BSL 1.1; TimescaleDB CAGGs under TSL + time-series only; Cube.dev multi-process + paywalled features + conflicts with existing `CubeQueryV2` & BetrVG security).

**Handling mutable records (e.g., support tickets) in ClickHouse:**
- **Current ticket state** (mutable): `ReplacingMergeTree(updated_at)` queried via `FINAL` (or atomic `EXCHANGE TABLES` on batch sync for < 10M rows).
- **Ticket history / transitions / snapshots** (append-only): plain `MergeTree` partitioned by month (`toYYYYMM(event_date)`).

### 4.3 The coding query interface — what the "coding option" is

**Question (owner):** "mdx is not a necessity, but we need to have a coding option. can be sql
or whatever, but I need the most ideal option. that's what I want gemini high to research."

**Verdict (working hypothesis — Gemini MUST validate it in research artifact R1, 7.1, before
Phase 3 ships): the coding option is CQL — a small SQL-like language that compiles to the
existing JSON `CubeQuery` contract.**

**Why this shape (the analysis R1 must confirm or refute):**
1. **It is SQL-shaped, not SQL.** A coder/agent writes `SELECT … FROM cube WHERE … GROUP BY …`
   and gets a *validated, schema-checked* query. No joins, no subqueries, no arbitrary
   expressions: the "cube" is a closed vocabulary (measures, dimension levels, time levels)
   resolved against the cube schema, so the attack surface of "SQL over our data" is reduced to
   "identifier + literal against a whitelist" (5.9.1). Real SQL pass-through is rejected: it
   would bypass the semantic layer, the scope chain, and the limits — the exact things the
   three-ways rule exists to protect.
2. **JSON `CubeQuery` v2 stays the machine contract.** CQL is a projection *onto* it: the parser
   emits a `CubeQueryV2`, which then flows through the single existing pipeline
   (`prepareCubeQuery` → executor → post-process). No second evaluation path (1.2 "one chain"),
   and every advanced feature (calculated measures, Top-N, cell formats) remains reachable via
   JSON — CQL deliberately does not cover them (5.6.3), keeping the grammar small enough to be
   provably safe and trivially documentable for agents.
3. **MDX is documented as legacy, not extended** (1.3.6): `fromMdx` keeps old reports alive; the
   RE evidence (Section 2) documents exactly why a free MDX parser is a liability (Finding A:
   one quoting bug silently voided entire slicers). The eazyBI experience is the argument.
4. **All three ways, one service.** CQL is accepted by the same read service that the UI and MCP
   use (5.7), so "every capability reachable over all three ways" holds by construction.

**Alternatives R1 must evaluate and score** (matrix in 7.1): (a) raw SQL pass-through;
(b) a fuller SQL subset (JOINs, subqueries); (c) GraphQL; (d) JSON-only (no text form);
(e) eazyBI-style `pivot_table` JSON (axis objects). The verdict stands unless R1 produces
counter-evidence the owner accepts.

---

## 5. Prescriptive implementation contract

### 5.1 The executor seam

**5.1.1 The interface (new module `src/lib/cube/exec/types.ts`).**

```ts
/** What the shared pipeline hands to an executor: a fully validated, prepared query. */
export interface ExecutorInput {
  cube: CubeDef;                 // resolved, with logicalDimensions populated
  query: CubeQueryV2;            // after upgradeQuery + prepareCubeQuery validation
  calc: CompiledCalc;            // compiled calculated measures (expr.ts)
  calcMembers: CompiledCalculatedMembers;
  teams: string[] | null;        // cubeScope result — the ONLY scoping information
  today: string;                 // injectable ISO day (deterministic fixtures)
  budget: { maxTupleLookups: number; maxCells: number; maxRows: number };
}

/** The aggregation answer: a grid of (row-tuple, column-tuple, measure) values. */
export interface ExecutorGrid {
  rows: RowTuple[];              // one per GROUP BY combination (see 5.3.3)
  values: Map<string, number | null>;  // key = rowKey|columnKey|measureKey
  columnTuples: ColumnTuple[];
  /** Optional non-additive rollup totals (e.g. deduplicated distinctCount via GROUPING SETS). */
  rollupTotals?: {
    columnTotals?: Map<string, number | null>;
    rowTotals?: Map<string, number | null>;
    grandTotal?: Map<string, number | null>;
  };
  meta: { source: "memory" | "clickhouse"; elapsedMs: number; cacheHit?: boolean };
}

export interface CubeExecutor {
  readonly id: "memory" | "clickhouse";
  /** Capability flags the router and compiler check before delegating. */
  readonly capabilities: {
    showEmpty: boolean;
    groupingSets: boolean;
    topNPushdown: boolean;
  };
  execute(input: ExecutorInput): Promise<ExecutorGrid>;
}
```
The memory executor wraps the **existing** `resolveAxes` + `createCellEvaluator` unchanged
(`exec/memory.ts`); its `ExecutorGrid` is byte-identical to today's internal result (proven by
the golden masters). The ClickHouse executor (`exec/clickhouse/`, using pure-TS `@clickhouse/client`
over HTTP with `readonly = 1` and `max_execution_time`) is built in Phase 1. **No executor may bypass
`prepareCubeQuery`** — validation, upgrades, and limits run exactly once, upstream.

**5.1.2 The refactor that makes the seam real (Phase 0).** Today
`postprocessResult(cube, index, query, axes, evaluator, calc)` reads cells from the in-memory
evaluator. Extract the shaping stages (row filters → hideEmpty → Top/Bottom N + "All others" →
sort → limit → calcs → totals → cellFormats) into `shapeResult(cube, query, grid, calc,
calcMembers, opts)` operating on an abstract `GridReader` (`cell(rowKey, colKey, measure)`,
`rowTuples()`, `columnTuples()`). The memory path implements `GridReader` over the existing
evaluator; the ClickHouse path over the ClickHouse row set. **Acceptance: `npm run golden:check` stays green
with zero diff** — the refactor must be behavior-neutral.

**5.1.3 Routing (`exec/route.ts`).**
```
chooseExecutor(cube, source):
  override = cube.execution            // optional per-cube field, "memory"|"clickhouse" (harness knob)
  if override: return it
  if source.kind === "clickhouse": return clickhouseExecutor
  return memoryExecutor                // sample | csv | api (unchanged behavior)
```
`fallbackPolicy`: if the ClickHouse executor throws `E_NOT_SUPPORTED` (a feature it cannot express,
5.2), the router may fall back to the memory executor **only if** the source row count ≤ the
50 k cap AND the data can be loaded (it cannot, for `clickhouse` sources — so for `clickhouse` sources
`E_NOT_SUPPORTED` is a hard error, loudly). All routing decisions log
`event: "cube.exec.route"` with `{ cubeId, executor, reason }`.

### 5.2 Error taxonomy (shared, all executors)

One error type `CubeQueryError` with an English **code** and a German **message** (editor
context: English message — the editor is fully English; keep the code stable, messages
localized by context). Codes:

| Code | Meaning | HTTP (API) |
|---|---|---|
| `E_UNKNOWN_CUBE` / `E_UNKNOWN_MEASURE` / `E_UNKNOWN_DIMENSION` / `E_UNKNOWN_LEVEL` / `E_UNKNOWN_MEMBER` | identifier not in the cube schema / member not in the level (the anti-Finding-A rule, 2.8) | 400 |
| `E_QUERY_LIMIT` | a `CUBE_LIMITS` ceiling exceeded (message names which) | 400 |
| `E_CELLS_EXCEEDED` | estimated grid > `maxCells` (40 000) — checked BEFORE SQL runs (5.3.6) | 400 |
| `E_AGG_STALE` | agg table present but stamp mismatch — **warning, not an error**: log + fall back to fact SQL (2.4.5 semantics); surfaced in `meta` | — |
| `E_SQL_TIMEOUT` | `statement_timeout` hit | 504 |
| `E_SOURCE_UNAVAILABLE` | `DATABASE_URL` unset, table missing, or pool error | 503 |
| `E_NOT_SUPPORTED` | feature combination the SQL executor cannot express (e.g. `distinctCount` with a stale/absent agg AND > 50 k rows, `showEmpty` over a grid > `maxCells`) | 409 |
| `E_SCOPE` | viewer may not query this cube/team (existing `cubeScope` errors, unchanged) | 403 |

Rules: no 500 for a bad request (quirks 6/14 lesson); every error logs
`event: "cube.query.error"` with the code, cubeId, and (for SQL) the rendered statement
identifiers only — never parameter values.

### 5.3 The CubeQuery→SQL compiler (new module `src/lib/cube/exec/sql/`)

Files: `plan.ts` (types), `compile.ts` (prepared query → `SqlPlan`), `render.ts` (`SqlPlan` →
parameterized SQL string), `execute.ts` (pg execution → `ExecutorGrid`), `drillthrough.ts`.
The compiler is **pure** (no I/O): `compile(input) → SqlPlan`, so it is unit-testable and the
harness can inspect plans.

**5.3.1 Sources: the new `pg` source kind.** `definition-store.ts` gains source kind `pg`:
`{ kind: "pg", table: "schema.table" | "table", label }`. Table names are validated
`/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/`. `table.info` for a `pg` source:
`asOf` = `to_char(now(),'YYYY-MM-DD"T"HH24:MI:SS"Z"')` at load time **plus** the
`source_refresh` row for that table (see 5.8.2 refresh triggers), `rowCount` =
`SELECT count(*)` (cached per refresh). The 50 k CSV cap stays for `csv` sources and applies to
`api`-fetched payloads as today; `pg` sources have **no row cap** — that is the point.

**5.3.2 The fact view (event model — the single most important semantic).** The cockpit's
mapping defines, per source column, a role: dimension / measure / date / team
(`definition.ts`). A row with date columns is **not one fact per row**: each non-empty date
column on a row is one *event* on that day; the date's own count measure and every measure with
`bookedBy` = that date column are booked to that event. (See the `definition.ts` header comment
and the `bookedBy` validation at line ~249.) The memory engine materializes this expansion in
`extractCubeData`; the SQL path expresses it as a **view built from the mapping**:

- **No date columns:** fact view = the source table itself (one row = one fact group).
- **Date columns:** fact view = the source table expanded via `LATERAL`:
```sql
-- fact view for a cube with date columns d1, d2 (event rows):
select e.event_date,
       <transformed dimension columns…>,
       <team column>,
       CASE WHEN e.kind = 'd1' THEN <m expression for measures bookedBy d1> END AS "m1",
       CASE WHEN e.kind = 'd2' THEN <m expression for measures bookedBy d2> END AS "m2"
from "src_table" s
cross join lateral (
  select s.d1::date as event_date, 'd1' as kind where s.d1 is not null
  union all
  select s.d2::date as event_date, 'd2' as kind where s.d2 is not null
) e
```
- A measure's *event value* is NULL for events not booked to its date column; `SUM` skips NULLs
  — exactly the memory semantics. The date's own **count measure** (`Anzahl nach <Datum>`) is
  `1` per event row of that kind → `SUM(CASE WHEN e.kind='d1' THEN 1 END)`.
- **`COUNT(*)` measures** (rowCount) over a date-cube count **event rows**, not source rows —
  the `LATERAL` expansion guarantees this automatically.
- **Transforms** (`textPart`, `scale`, `dateFormat`, `memberLabels`) are declarative mapping
  fields (1.2); the compiler translates them to SQL expressions: `textPart` first/last-n and
  before/after-separator → `left()/right()/split_part()`; `scale` → `* /` arithmetic;
  `dateFormat` → `to_date(..., '<pg fmt>')::date`; `memberLabels` → a mapping table
  `cube_member_label_<cubeKey>_<dimKey>` (maintained by the builder, 5.8.2) joined in, or an
  in-SQL `CASE` when the label list ≤ 50 entries. The mapping is validated at cube-save time:
  a transform that is not translatable to SQL makes the `pg` source reject the cube with a
  German error (no silent approximation).

**5.3.3 Level columns and the core aggregation statement.** For each level the compiler needs
the **key expression** on the fact view:
- plain dimension level: the (transformed) source column;
- time level: the deterministic SQL expression from the table in 5.3.7;
- team level: the team column.

The core statement (the S2 pattern, modernized) for a query with row levels `Lr1..Lrn`, column
levels `Lc1..Lcm`, page members on levels `Lp1..Lpk`, and scope teams:
```sql
select <rowLevelExpr> as "c0", …, <colLevelExpr> as "cn",
       <aggExpr(measure_i)> as "m0", …
from <factView>
where <pageLevelExpr_j> = $j          -- one per page member ([v1.2] see P1 note below)
  and <filterLevelExpr> in ($…, …)    -- one per `filters` entry
  and <teamCol> in ($…, …)            -- scope predicate (5.3.5)
  <timeFilter predicate>              -- 5.3.7
group by <rowLevelExprs…, colLevelExprs…, pageLevelExprs…>
order by <canonical member rank per row level (8.1 E4), then the measure sort key if sort.by is a measure>  -- [v1.2]
```
**Page-level rule (P1) — [v1.2]:** the binding rule is that each page member contributes its
`WHERE` predicate. Including the page level in `GROUP BY` as well is the captured shape
(Appendix A.1) and is semantically neutral (a column fixed to a constant by `WHERE` cannot
change the result); it is kept in the rendered statement for capture fidelity, but is **not**
required — correctness is asserted by the page-filtered parity vectors (G6, P3), not by the
statement shape (8.1 E1).
**Nonempty:** a `GROUP BY` only produces combinations that have facts — this *is* the memory
engine's default nonempty behavior. `showEmpty: true` is the one case needing more (5.3.4).
**Result streaming:** rows are read in batches of 100 000 (`cellBatchSize` analogue, 2.5);
if the batch count would exceed `maxCells / rows-per-cell`, abort with `E_CELLS_EXCEEDED`
(pre-check first, 5.3.6).

**5.3.4 `showEmpty: true`.** Requires the full member grid of the row levels: render the
level enumerations (S1, one statement per row level, each capped at `filterMembers` = 300),
build the cross product in the app (size-checked against `maxCells`), then
```sql
select … group by …
```
over the fact view, and `LEFT JOIN`-materialize in the app (empty combination → `null`
values, exactly the memory semantics). If grid size > `maxCells` → `E_NOT_SUPPORTED`
(message: grid too large for showEmpty on a large source).

**5.3.5 Scope.** `teams: string[] | null` → `and <teamCol> in ($1..$n)` (null → no predicate).
The team column is the mapping's team column, transformed like any dimension. **Invariant:**
the predicate is always rendered for non-null scope; there is no scope-less code path in the
SQL executor (parity rule 3.4 runs every vector under every scope).

**5.3.6 Pre-flight limits (before any SQL).** The compiler estimates the grid:
`|rows| ≤ (Π row-level cardinalities or member-list sizes)`, cardinalities from a cached
per-cube, per-level `SELECT count(DISTINCT <levelExpr>)` (the S1-shape probe, cached with the
source stamp, capped at 300 each). If `|rows| × |cols| > maxCells` or `> maxRows` after
limit → `E_CELLS_EXCEEDED`/`E_QUERY_LIMIT` before touching the fact table.

**5.3.7 Time levels — exact SQL semantics (parity-critical).** All arithmetic in UTC (the
memory engine is pure-UTC on ISO day strings, `time.ts`). With `event_date date` (UTC):

| Level key | SQL key expression | Memory counterpart |
|---|---|---|
| `Jahr` | `extract(year from event_date)` | `dayLabel` year |
| `Quartal` | `extract(quarter from event_date)` | month→quarter |
| `Monat` | `extract(month from event_date)` | `monthOf` |
| `Tag` | `extract(day from event_date)` | day of month |
| `Zeit` | `event_date` (as `YYYY-MM-DD` text) | the ISO day string |
| `IsoJahr` | `extract(isoyear from event_date)` — verified | `isoYearOf` (`time.ts`, ISO Thursday-year rule) |
| `IsoWoche` | `extract(week from event_date)` — verified (PG's `WEEK` **is** the ISO-8601 week number) | `weekOf` / `isoWeekOf` |
| `Wochentag` | `extract(isodow from event_date)` → label `Mo..So` (`CASE`) | `weekdayOf` |

**Note (verified 2026-12-15 against live PostgreSQL 16):**
- PG has **no `isoweek` extract unit** (that is MySQL; on PG `extract(isoweek …)` errors with
  `unit "isoweek" not recognized`). Use `extract(week …)` — PG's `WEEK` is defined per
  ISO 8601, identical to the `weekOf`/`isoWeekParts` algorithm in the cockpit.
- The tempting shortcut `extract(year from date_trunc('week', d))` is **wrong at ISO
  year boundaries** (e.g. `2019-12-30` is ISO **2020**-W01 but yields 2019). Use
  `extract(isoyear …)` instead.
- Cross-checked live: 58 boundary-heavy dates (Jan 1 + Dec 28–31 for 2018–2028, leap day,
  mid-year samples) — the cockpit's `isoWeekParts`/`isoYearOf` and PG `ISOYEAR`/`WEEK`
  agree on **all 58** (year and week number).
- The parity harness MUST still include these boundary dates as dedicated vectors (the
  verification above is of the *expression choice*; the vectors guard the whole pipeline).
  If any future mismatch appears, the SQL expression is fixed — never the memory engine.
`legacy_week` (`Zeit` as "Kalenderwoche", hidden) is a legacy calendar-week algorithm; the
compiler supports it only if it reduces to a standard SQL expression — otherwise cubes whose
queries use `legacy_week` route to the memory executor for `sample/csv` sources and answer
`E_NOT_SUPPORTED` for `pg` sources (documented limitation, YAGNI: it is hidden/legacy).
`timeFilter` compiles to a predicate on `event_date` (day bounds) or on the corresponding level
expression for week/quarter/month units, using the same pure-UTC boundary functions
(`time.ts`'s `resolveTimeFilter` is the oracle; the harness pins it). Relative presets: the
compiler resolves them **in the app** (injected `today`) into concrete day bounds *before*
rendering — SQL never sees `rel:` ids.

**5.3.8 Measure semantics (the 5.2-safe mapping):**

| `CubeAggregate` | Fact SQL | Over an agg table |
|---|---|---|
| `sum` | `sum(col)` | `sum(agg_col)` |
| row-count measure (a `sum` measure whose value is 1 per event — the `rowCount` column / `Anzahl nach <Datum>` count measure) | `count(*)` over event rows | `sum(agg_fact_count)` (the agg groups event rows, so the per-group `COUNT(*)` IS the sum-of-ones — same value) |
| `avg` | `avg(col)` | `sum(agg_col) / nullif(sum(agg_fact_count), 0)` |
| `min` / `max` | `min(col)` / `max(col)` | `min(agg_col)` / `max(agg_col)` (idempotent — safe) |
| `distinctCount` | `nullif(coalesce(count(distinct col), 0), 0)` **[v1.2]** | **NOT over the agg** — forces `NO MATCH` (2.4.6: the measure bit is simply not set for distinct measures; document this in metadata) |
| `calculated` | not in SQL — evaluated post-aggregation over the grid (5.1.2), identical to the memory path | same |

**Empty-set semantics — [v1.2]:** every aggregate with zero contributing facts yields an empty
cell (`null`) — including `distinctCount` and row-count measures (verified:
`eval-cell.ts:108-130`, `readAggValue`); a real sum of `0` stays `0`; `max` over an all-negative
**non-empty** set returns the true maximum (the eazyBI shadow aggregator's `NULL` there is the
divergence we do **not** replicate — 2.6 item 2, pinned by vector G8). For SQL: `GROUP BY`
never emits an empty group, so this holds by construction; in the `showEmpty` `LEFT JOIN` path
(5.3.4) render empty combinations as `null` explicitly, and use `nullif(coalesce(...), 0)`
rather than bare `count()` for any per-combination or ungrouped count expression (8.1 E2).
Distinct columns: the memory engine never counts a missing/empty source value
(`fact-index.ts:767-769`), so the fact view must normalize empty strings to `NULL`
(`nullif(<transformed col>, '')`) before `count(distinct col)` runs — Postgres
`count(distinct …)` ignores `NULL`s, which then matches the memory engine exactly (`[v1.3]`).

### 5.4 SQL drill-through (mirrors captured S5)

`drillThroughForViewer` (existing, `resolve.ts`) gains the SQL path behind the same
`cubeScope` gate. The existing `POST /api/cubes/drillthrough` request shape is unchanged.
Rendering (the S5 pattern):
```sql
select <attribute expressions in `return`, labeled> 
from <factView>
where <cell context: row-level predicates AND column-level predicates AND page predicates>
  and <scope predicate>
order by <row levels…, then measure desc>          -- stable, documented order
limit $n                                           -- ≤ 1000 (route's maxRows)
```
- Flat, **no GROUP BY / no aggregate** (S5).
- `return` entries are **schema keys** (dimension levels / measures), validated against the
  cube schema at the API boundary (zod); a level key selects that level's key expression, a
  measure key its column. Empty `return` = the route's existing default set (unchanged
  behavior, from the mapping's non-`ignore` columns).
- `ignore`-marked columns never appear (existing rule). Per-person columns only when the
  scope allows (existing `drillThroughForViewer` gate — unchanged).
- `LEFT OUTER JOIN` is used for dimension tables that may legitimately lack a value (the
  `(none)` case); the fact view's own columns are plain.

### 5.5 Per-person data in the SQL path

Unchanged law (1.2/1.3): `perPerson` cubes require `canSeePerPersonIn` for the team **before**
execution; the scope predicate (5.3.5) is the enforcement in SQL; result grids never contain
rows outside scope; drill-through is the only raw-row surface and keeps its existing column
filtering. The parity harness runs per-person vectors under allowed and denied scopes
(3.4) — a denied scope that returns data is a parity **failure**, i.e. a security bug caught
by the check suite.

### 5.6 CQL — the Cube Query Language (the coding option, 4.3)

**5.6.1 Grammar (complete; nothing outside it parses):**
```
query        := SELECT select_list FROM ident
                [ WHERE predicate { AND predicate } ]
                [ GROUP BY ident { , ident } ]
                [ PAGE ident = literal { AND ident = literal } ]
                [ ORDER BY order_item { , order_item } ]
                [ LIMIT positive_int ]

select_list  := measure_ref { , measure_ref }
measure_ref  := ident [ AS ident ]
predicate    := ident op literal
              | ident IN ( literal { , literal } )
              | ident BETWEEN literal AND literal
              | ident IS [ NOT ] NULL
op           := = | != | <> | < | <= | > | >=
order_item   := ( ident | LABEL ) [ ASC | DESC ]
literal      := 'text' | integer | decimal | date-literal ('YYYY-MM-DD')
ident        := [A-Za-z_][A-Za-z0-9_]*
```
Case-sensitive keywords (SELECT/FROM/WHERE/GROUP BY/PAGE/ORDER BY/LIMIT/AS/AND/IN/BETWEEN/IS
NOT NULL/ASC/DESC); `LIMIT`/`LABEL` also accepted lowercase. Identifiers are the cube's
**keys** (dimension keys, time-level keys `Jahr|Quartal|Monat|Tag|IsoJahr|IsoWoche|Wochentag|Zeit`,
measure keys, the team level key). Max statement length 2 000 chars (new constant in
`CUBE_LIMITS.facade = { maxLen: 2000, maxPredicates: 8, maxIn: 300, maxLimit: 1000 }`).

**5.6.2 Compile target (exact).** CQL never reaches an executor directly; it becomes a
`CubeQueryV2`:
- `SELECT` → `measures` (AS-alias becomes `memberLabels` display only, keys stay).
- `GROUP BY` → `rows` (≤ 2 levels — `CUBE_LIMITS.rows`; more → `E_QUERY_LIMIT`).
- `WHERE` equality/`IN`/`IS [NOT] NULL` on a level key → `filters: [{ dim, members }]`
  (`IS NULL` → the `__NONE__` member key, `IS NOT NULL` → all members except none — the
  compiler enumerates from the level's member list, capped at `filterMembers`).
- `BETWEEN` on a **day-level** time key (`Zeit`) → `timeFilter { from, to }` (day bounds);
  `BETWEEN` on any other level → enumerated member range (months ≤ 12, days ≤ 31, quarters ≤ 4
  — always below the cap; non-time levels with unknown cardinality → `E_QUERY_LIMIT` if the
  enumerated range > `filterMembers`).
- `PAGE` → `pages: [levelKey]` plus the corresponding single-member `filters` entry (pages
  keep the existing semantics: the selection lives in `filters`, 1.2).
- `ORDER BY <measure>` → `sort: { by: <measure>, dir }`; `ORDER BY LABEL` → `sort: { by:
  "label" }` (the existing label sort); no `member`/`total` fields (cross-table sort variants
  stay JSON-only, 5.6.3).
- `LIMIT n` → `limit: n` (≤ 1000).
- Everything else in `CubeQueryV2` is simply absent (defaults).
After compilation, the standard `prepareCubeQuery` validation runs **again** on the result —
CQL cannot smuggle in a query the schema check would reject.

**5.6.3 Deliberately NOT in CQL (hard `E_NOT_SUPPORTED` with a German hint pointing to the JSON
query):** calculated measures, calculated members, `top`/`bottom` N, `rowFilters`, `calcs`,
`cellFormats`, `totalColumn`, drill/hierarchy navigation, `showEmpty`, MDX expressions.
Rationale (4.3.2): CQL is the *safe projection* for coding/agent use; the JSON contract keeps
full expressiveness. The grammar's smallness is the security feature.

**5.6.4 Parser implementation.** Hand-written, ~200 lines, no new dependency: tokenize
(identifiers, quoted strings with `''` escape, numbers, keywords, punctuation) → recursive-descent
over the grammar above. Every failure → `CubeQueryError` with a code (`E_CQL_SYNTAX`,
`E_CQL_SEMANTIC`, or the underlying schema code) and, in editor context, an English message
with position. ReDoS is a non-issue (no regex in the parser; the existing ReDoS guard applies
to `memberLabels` regexes as today).

### 5.7 Three-ways exposure (closes the known gap, 1.2)

One new shared read service: `src/lib/api/cubes.ts` — `listCubesForViewer(user)`,
`cubeMetadataForViewer(user, cubeId)`, `runCqlForViewer(user, cubeId, cql)`,
`runQueryForViewer(user, cubeId, query)`. It wraps the existing `resolve.ts` chain
(`cubeScope` → load/execute → serialize via `src/lib/cube/api.ts`) — **no parallel logic**,
same scope/role checks as the UI (the "same shared read-only service" pattern of Issue #10).

1. **OpenAPI (new, under the existing `/api/v1`):**
   - `GET /api/v1/cubes` → cube list the viewer may query (id, label, source kind, execution
     path, perPerson flag).
   - `GET /api/v1/cubes/{cubeId}/metadata` → schema: dimensions (levels, members ≤ 300),
     measures (aggregate kind, unit, decimals), time hierarchies + level keys, CQL capability
     flags.
   - `POST /api/v1/cubes/{cubeId}/query` → body `{ "cql": "<CQL>" }` **xor** `{ "query":
     <CubeQueryV2 JSON> }` (mutually exclusive; both → 400). Response: the shared serialized
     grid (identical shape to `POST /api/cubes/query`), plus `meta` (executor, aggUsed,
     elapsedMs).
   - `POST /api/v1/cubes/{cubeId}/drillthrough` → same as existing drill-through, v1 surface.
   - Auth: session cookie **or** PAT (existing token machinery; a `cubes` scope entry is added
     to the token scope list — `read`/`*` already imply it). Never trust a client-supplied
     scope or team (existing rule).
   - OpenAPI document extended in `src/lib/api/openapi.ts` (self-hosted spec at
     `/api/v1/openapi.json`, Swagger UI at `/api/v1/docs` — no CDN, existing rule).
2. **MCP (new tools in `src/lib/mcp/index.ts`):** `cube_query` (`{ cube, cql? }` or
   `{ cube, query? }`) and `cube_metadata` (`{ cube? }`) — thin wrappers over the shared
   service, same `text()`/`errorText()` envelope as the existing tools, stateless per request.
   Read-only, team-scoped → **LOW risk** under the risk protocol (5.8.2 assessment).
3. **UI (new, English — the editor is English):** the report editor's builder gains a **Query**
   panel (Source tab): a CQL input with live validation (compile → show the resulting JSON
   spec as today's spec view; errors inline). "Apply" converts CQL into the report's
   `CubeQueryV2` spec — the stored form stays JSON (1.2: the `QueryCube` tag keeps its `spec`
   attribute; CQL is an *input*, never a stored format). No dedicated query-console page
   (YAGNI) — the editor is the UI home.

**Frozen:** the existing `/api/cubes/*` + `/api/mdx/execute` surface stays as-is (legacy,
session-auth only); the v1 surface is the canonical one going forward. MDX via
`/api/mdx/execute` remains for old-report compatibility, documented as legacy (1.3.6).

### 5.8 Pre-aggregation subsystem — **[v2.0 ELIMINATED / ARCHIVED FOR REFERENCE]**

> **[v2.0 Decision, 2026-12-15]:** With ClickHouse (Apache 2.0) adopted as the dedicated OLAP engine (Section 4.2), this custom Mondrian-style RAG pre-aggregation subsystem (`agg_*` tables, bitmask matchers, `cube_agg_registry`, rebuild endpoints) is **eliminated and will NOT be built**. ClickHouse natively serves 10M–1B+ row ad-hoc `GROUP BY`, `uniqExact` (`distinctCount`), and `GROUPING SETS` sub-second, offers built-in `use_query_cache = 1` for repeated dashboards, and supports native ClickHouse Materialized Views / Projections if a future 1B+ row cube ever needs pre-aggregation. The original v1.4 design below is retained only as historical reference.

**5.8.1 Declaration and registry (archived).** The cube definition gains an optional block (data, not
code — rule 1.3.8):
```ts
// in CubeDefinition (definition.ts), optional:
agg?: {
  /** Level keys to cover, e.g. ["Queue", "Jahr", "Monat", "Zeit"]. Each expands to its
   *  full ancestor chain automatically (collapsed-level continuity, 2.4.3 rule 3). */
  levels: string[];
  /** Measure keys to cover; default = all base (non-calculated) measures. */
  measures?: string[];
  /** Minimum fact rows below which building is skipped (default 100_000). */
  minRows?: number;
}
```
Registry table (history store, created idempotently on first use):
```sql
CREATE TABLE IF NOT EXISTS cube_agg_registry (
  cube_id          text PRIMARY KEY,        -- one agg table per cube in v1 (YAGNI)
  table_name       text NOT NULL,           -- agg_<sanitized_cube_id>
  level_bits       jsonb NOT NULL,          -- { "<dimKey>:<levelKey>": <int bit> }
  measure_bits     jsonb NOT NULL,          -- { "<measureKey>": <int bit> }
  fact_count_col   text NOT NULL DEFAULT 'agg_fact_count',
  source_stamp     text,                    -- usable only when == current source stamp
  built_at         timestamptz NOT NULL DEFAULT now(),
  row_count        bigint,
  source_rows      bigint                   -- fact row count at build time (size guard)
);
```
**Validation at build time (loud, 2.4.1/2.4.3):** every `levels` entry must be a known
dimension or time-level key (else build fails, German error); covered measures must be base
measures with a translatable aggregate (`sum|count|avg|min|max` — `distinctCount` measures are
**excluded** and logged, 5.3.8); the level→column resolution (5.3.2/5.3.3) must succeed for
every covered level; ancestor expansion is applied. A build failure never leaves a half-state:
the staging table is dropped, the registry row is left untouched (the old agg keeps serving,
5.8.3).

**5.8.2 The builder (the only mutating capability in this spec).**

*DDL pattern* (the 2.4.2 shape, from the mapping):
```sql
CREATE TABLE <staging> AS
SELECT <key column per covered level…>,
       <aggExpr(measure) per covered measure…>,
       COUNT(*) AS agg_fact_count
FROM <fact view>
GROUP BY <key columns…>;
```
*Build protocol* (one transaction where possible; Postgres `CREATE TABLE AS` cannot run inside
a DDL transaction with `RENAME`, so the protocol is):
1. `CREATE TABLE <cube>_agg_staging AS …` (statement_timeout relaxed to 10 min for this
   statement only; single build per cube at a time — an in-process mutex, the
   `actorThreads=1` analogue).
2. **Total check:** `SELECT <per-measure totals> FROM <staging>` must equal
   `SELECT <same> FROM <fact view>` (the 2.4.2 invariant: "sum(store_sales)=553,390.66, matches
   the fact table"). Integer measures: exact. Decimal measures: relative error ≤ 1e-9.
   Mismatch → drop staging, fail loudly (`event: "cube.agg.build"` with `"status":"failed"`).
3. `DROP TABLE IF EXISTS <old>; ALTER TABLE <staging> RENAME TO <old-name>` (atomic swap).
4. `INSERT … ON CONFLICT` the registry row with the **current** source stamp, `built_at`,
   row counts.
5. **Member-label tables (5.3.2):** for each dimension level with `memberLabels`, upsert
   `cube_member_label_<cubeKey>_<dimKey>` (`level_key text, label text, PRIMARY KEY
   (level_key)`) from the current mapping — the label list is mapping data, not query input,
   so this is the only place it may be written.
*Triggers:* (a) **after source refresh** — the refresh/import endpoints call
`scheduleAggBuild(cubeId)` (in-process, debounced); (b) **schedule** — same pattern as
`POST /api/reports/generate` + `REPORTS_TOKEN`: a new `POST /api/cubes/agg/build` accepting
`Authorization: Bearer <CUBE_AGG_TOKEN>` (timing-safe compare) **or** an admin session;
`CUBE_AGG_TOKEN` is a new config entry (schema + `.env.example`); the production scheduler
(open point in CLAUDE.md) hits it on a daily cadence once it exists; (c) **on demand** from
the same endpoint by an admin. Builds are idempotent (same protocol every time).
*Risk assessment (binding protocol, 1.3.3):* (a) mutates? yes — only `agg_*` staging/final
tables + the registry row; never source data. (b) personal data? no more than the source
table itself, which is already queryable in aggregate by the same viewers; per-person cubes
with `agg` are rejected at save time (pre-agg of per-person data is a separate HIGH-risk
topic — ask first). (c) cross-team leak? no — the agg is unscoped and is only *read* through
the scope-predicated query path (5.3.5); a scope never widens. (d) LLM/cost? no. → **LOW**,
buildable directly, with the gates above.

**5.8.3 Matching, invalidation, routing (the 2.4.6 rule, implemented).**
At query time, for a `pg` cube:
1. Look up the registry row. None → fact SQL (`NO MATCH`, logged).
2. **Stamp check:** current source stamp (5.3.1) ≠ `source_stamp` → treat as absent
   (`E_AGG_STALE` warning logged, fact SQL) — **never serve stale aggregates** (this is the
   deliberate divergence from a naive "table exists, use it").
3. **Super-set match:** requirement bits = every level key used anywhere in the query (row
   levels, column levels, page levels, filter levels — a filter on an uncovered level is a
   requirement, per 2.4.5) ∪ every requested measure (a `distinctCount` measure forces
   `NO MATCH`; a calculated measure requires its referenced base measures). All required bits
   set in the registry → **`MATCH`**: render the 5.3.3 statement against the **agg table**
   (single flat table, no joins, the 2.4.4 shape), with `count`/`avg` reconstructed via
   `agg_fact_count` (5.3.8). Else → **`NO MATCH`**: fact SQL. The two paths return the same
   grid by construction — parity rule (3.4) asserts it for every vector with and without the
   agg present.
4. Log `event: "cube.sql.route"` with `{ cubeId, route: "agg"|"fact", agg: <table>?, reason }`.

### 5.9 Security and limits of the SQL path

**5.9.1 Injection surface (complete ruleset):**
- **Identifiers** (tables, columns) enter SQL **only** from the mapping, which is
  server-written (`definition-store`) and validated at save with
  `/^[A-Za-z_][A-Za-z0-9_]*$/` (schema prefix optional, one dot). The renderer double-checks
  every identifier against this regex and quotes them `"…"`; a failure is a programmer bug →
  throw before execution.
- **Values** enter SQL **only** as `$n` placeholders via `pg`'s parameterized query API.
  There is no string-built value anywhere in the renderer; the renderer is a pure function of
  `(plan, params)` and the harness includes a test that asserts no unescaped user value can
  reach the SQL string (fuzz literals: quotes, `;`, `--`, `/*`, unicode).
- The query path performs **only `SELECT`**. No `COPY`, no DML, no DDL. The builder (5.8.2)
  is the sole DDL/DML path and is token/admin-gated.
- `statement_timeout = CUBE_SQL_TIMEOUT_MS` (default 30 000; config entry + `.env.example`)
  on every query-path statement; `search_path` left at the database default (table names are
  schema-qualified when the mapping says so).
- Concurrency: the pool (`DATABASE_POOL_MAX`) bounds parallel statements; the in-flight
  executor has no extra queue (YAGNI).

**5.9.2 Limit enforcement parity.** Every `CUBE_LIMITS` value that constrains the *result*
(`maxRows`, `maxCells`, `limit`, `filterMembers`, member lists) is enforced **identically** by
both executors — the compiler's pre-flight (5.3.6) and the shared shaping stage (5.1.2) are
the two checkpoints; the harness runs over-limit vectors expecting the same code from both.

### 5.10 Parity & benchmark harness (the "comparison" apparatus, 4.1)

**5.10.1 `scripts/parity.ts` → `npm run parity:check`.** Pipeline:
1. Set up a scratch Postgres schema `cube_parity` (requires `PARITY_DATABASE_URL` env; the
   script refuses to run without it — CI/local must provide a disposable DB; never the
   production `DATABASE_URL`).
2. Load fixtures (3.3): FoodMart (G1–G8 oracle) + synth 250 k (1 M when `PARITY_BIG=1`).
3. For every vector in `fixtures/vectors.json` × every fixture × every scope (3.4): run the
   **memory** executor (fixture rows loaded via the standard `definition-store` path as a
   `csv`-equivalent in-memory source) and the **sql** executor (fixture tables), then diff per
   3.4. With a built agg: re-run the sql executor and assert identical grids (the
   MATCH/NO-MATCH invariance, G7-style).
4. Emit a JUnit-like text report (vector, fixture, scope, executor, PASS/FAIL + diff excerpt);
   exit 1 on any failure. Runtime target < 10 min at 250 k.

**5.10.2 Golden-vectors file** `fixtures/golden-vectors.json` pins G1–G8 as literal assertions
on top of the differential check (3.1). Divergence of the *memory* executor from G1–G8 is a
regression of the existing engine → block.

**5.10.3 Benchmark `scripts/cube-bench.ts` → `npm run cube:bench`.** 1 M-row synth fixture,
10 representative queries (grand total; 1-dim group by; 2-dim cross table; page+filter;
timeFilter 12 months; top-50 + All others; drill-through 100 rows; distinctCount; avg;
showEmpty small grid), 5 warm runs each, report p50/p95 per query × executor × (fact|agg) as
JSON + table. **Acceptance (soft gate, owner review):** on the 1 M fact-table queries the SQL
executor beats the memory executor (this is the reason the path exists); with the agg table,
period-total queries improve ≥ 5× over SQL-fact (the RAG payoff, cf. the captured 3 ms agg vs
joined-fact numbers, 2.4.4). A miss here does not block a phase — it goes to the owner with
the report.

---

## 6. Phased rollout and acceptance criteria **[v2.0 updated]**

Every phase = one feature branch + PR (1.3.9). Every phase, without exception, ends with
**all** of: `npm run typecheck`, `npm run lint`, `npm run build`, the full cube check suite
(`builder:check`, `engine:check`, `cube:check`, `guard:check`, `table:check`, `olap:check`,
`olap2:check`, `time:check`, `dashboard:check`) and `npm run golden:check` green. A red golden
master at any point in any phase is a stop-the-line condition: the memory path must be
untouched in behavior.

### Phase 0 — Grid Seam (`D1a`), executor plumbing & harness baseline (no user-visible change)
**Deliverables:**
1. Behavior-neutral `GridReader` / `shapeResult` extraction in `src/lib/cube/postprocess.ts` (5.1.2) — `postprocessResult` delegates to `shapeResult` via a memory `GridReader` adapter; `npm run golden:check` byte-identical.
2. `src/lib/cube/exec/types.ts` (`CubeExecutor`, `ExecutorInput`, `ExecutorGrid`, `GridReader`, `CubeQueryError` taxonomy), `src/lib/cube/exec/memory.ts` (wraps existing `resolveAxes` + `createCellEvaluator` + `shapeResult`), and `src/lib/cube/exec/route.ts` (`chooseExecutor` routing `sample`/`csv`/`api` → `memory`, `clickhouse` → `clickhouse`).
3. `clickhouse` source kind plumbing in `src/lib/cube/definition-store.ts` (schema validation only — table name regex, optional database/table, `mode?: "mergeTree" | "replacing"`).
4. Config schema entries in `src/lib/config.ts` and `.env.example`: `CLICKHOUSE_URL`, `CLICKHOUSE_DATABASE`, `CLICKHOUSE_USER`, `CLICKHOUSE_PASSWORD`, `CUBE_SQL_TIMEOUT_MS` (all optional; app boots and runs identically without ClickHouse configured).
5. `scripts/parity-check.ts` (`npm run parity:check`) baseline verifying memory executor + seam contract + golden invariants.
**Acceptance:** `npm run typecheck`, `npm run lint`, `npm run build`, full cube check suite, `npm run golden:check`, and `npm run parity:check` all green; zero UI/API change.

### Phase 1 — ClickHouse SQL executor (`exec/clickhouse/`)
**Deliverables:**
- Pure-TS `@clickhouse/client` HTTP adapter (`src/lib/db/clickhouse.ts`) with `readonly = 1`, `max_execution_time`, `max_memory_usage`, and optional `use_query_cache = 1`.
- Pure compiler `src/lib/cube/exec/clickhouse/` (`plan.ts`, `compile.ts`, `render.ts`, `execute.ts`, `drillthrough.ts`):
  - Flat fact view + multi-date `ARRAY JOIN` unpivoting (ClickHouse equivalent of 5.3.2).
  - Exact UTC time levels: `toYear`, `toQuarter`, `toMonth`, `toDayOfMonth`, `toISOYear`, `toISOWeek`, `toDayOfWeek` (`Mo..So`), `formatDateTime(..., '%Y-%m-%d')`.
  - Parameterized `{p0:Type}` bindings, strict identifier allowlisting, mandatory `cubeScope` `WHERE team IN (...)` predicate.
  - Exact measures (`sum`, `avg`, `min`, `max`, `uniqExact` with empty-string→NULL normalization, `GROUPING SETS` for non-additive `distinctCount` totals, pushdown Top-N + `"All others"` for high-cardinality dims).
  - `E_*` error taxonomy wired into API, structured `event: "cube.clickhouse.*"` JSON logs, `scripts/cube-bench.ts` (1M/10M ClickHouse benchmark).
- Docker Compose service definition for local/prod `clickhouse/clickhouse-server` (Apache 2.0).
**Acceptance (hard):** `npm run parity:check` green comparing `memory` vs. `clickhouse` across every vector × scope (exact on integers/labels/ordering, ≤ `1e-9` relative tolerance on decimals, identical error codes, zero per-person/scope leaks).

### Phase 2 — Connector-agnostic ClickHouse ingestion (TiDi Connector #1 + Large CSV streaming)
**Deliverables:**
- Declarative ingestion contract (`source_id`, ClickHouse target table, schema mapping, Postgres `source_refresh` watermark) — TiDi is Connector #1, not hardcoded into the cube engine.
- TiDi incremental sync worker populating `tidi_tickets` (`ReplacingMergeTree(updated_at)` / atomic `EXCHANGE TABLES`) and `tidi_ticket_events` (append-only `MergeTree` partitioned by month).
- Streaming bulk CSV upload (> 50k rows) directly into ClickHouse tables without loading into Node.js heap.
- Server-side `search_members` (`ILIKE ... LIMIT 50`) for high-cardinality filter pickers (> 300 members).

### Phase 3 — CQL facade + three-ways `/api/v1/cubes*` & MCP + `validateOnly`
**Precondition:** research artifact **R1** (7.1) delivered and accepted (CQL vs. alternatives incl. Malloy).
**Deliverables:** CQL parser + compile (5.6), `src/lib/api/cubes.ts` shared service, `/api/v1/cubes*` endpoints + OpenAPI/Swagger UI (5.7.1), MCP `cube_query`/`cube_metadata` tools with `validateOnly: true` (5.7.2, D7), and the English editor Query panel (5.7.3).
**Acceptance (hard):** CQL vs. JSON differential parity green; three-ways rule verified (UI, `/api/v1`, MCP return identical grids under identical scopes); `guard:check` + full suite + golden green.

---

## 7. Open research tasks (Gemini deliverables)

These are the "research" parts of the owner's ask. Each is a written artifact committed with
the phase that depends on it; each states evidence, options, a recommendation, and what would
change the recommendation. They are **inputs to decisions, not decisions** — the verdicts of
Section 4 stand until the owner changes them.

### 7.1 R1 — The coding query interface (required before Phase 3 ships)
**Deliverable:** `docs/research/query-interface.md`.
**Task:** validate the CQL verdict (4.3) against the alternatives (raw SQL pass-through;
fuller SQL subset with JOINs/subqueries; GraphQL; JSON-only; eazyBI-style `pivot_table`
axis-JSON). Score each on: (1) safety under the three-ways rule (can it bypass scope/limits?);
(2) agent/LLM friendliness (how often would an LLM-generated query be valid on first try —
test with ≥ 20 realistic prompts against the FoodMart metadata); (3) expressiveness needed
for the actual use cases (report authoring, ad-hoc questions, dashboard data); (4) future
cost if the contract changes (4.1); (5) implementation effort. Cite the RE evidence where it
bears (e.g. Finding A as the cost of a free-form language; eazyBI's own UI converging on
`pivot_table` JSON + MDX behind it — and the friction that caused).
**Verdict rule:** CQL stands unless the artifact shows a materially better option **and** the
owner confirms in writing. If the owner overrides, the override is recorded in this spec
(changelog at the end) and the affected sections (5.6, 5.7) are amended.

### 7.2 R2 — DuckDB in-process for the CSV cap (only if triggered)
**Trigger:** a real source hits the 50 k CSV cap (owner report) — **do not build ahead of it**
(YAGNI). **Deliverable (short, ≤ 2 pages):** `docs/research/duckdb-csv.md` — feasibility of an
in-process DuckDB executor over uploaded CSVs as a third executor id behind the same seam,
including memory/CPU envelope for 1 M-row CSVs on the app's container limits, and the verdict
on whether to lift the CSV cap that way or to recommend PG staging for large CSVs.

### 7.3 R3 — Pre-agg sizing heuristics (with the Phase 2 report)
**Deliverable:** a section in the Phase 2 PR description + `docs/research/agg-sizing.md` if
non-obvious: which levels to cover for a given cube (from the 1 M benchmark: which queries
dominate runtime), the `minRows` default review (100 k), and the row-count target for the
agg table (the FoodMart reference: 7 373 agg rows from the full fact table ≈ 10:1
compression at day×product grain — publish the measured ratio per fixture).

---

## 8. Independent review (v1.2)

The original Section 8 review text was lost when the v1.2 review session was interrupted (a search
of the project tree, `eazybi_reverse`, `.claude`, and recent temp files found no surviving copy).
This section is a reconstruction from the in-file `[v1.2]` markers, with every claim and code
citation re-verified against the current source on 2026-12-15. Finding `E3` of the original
review did not survive and is explicitly noted as missing rather than fabricated; the remaining
findings (`E1`, `E2`, `E4`) preserve the IDs referenced in the body. Where Section 8 and
Sections 1–7 disagree, Section 8 wins, and open owner decision **D1** (8.2) blocks Phase 0 start.

### 8.1 Findings

- **E1 — P1: page level in `GROUP BY` is a capture artifact, not a correctness requirement.**
  - *Claim:* In the captured pivot SQL, the page-filter column (`the_year`) appears in both
    `WHERE` and `GROUP BY`. Normatively, a column fixed to a single constant by `WHERE` is
    constant across all result rows, so including it in `GROUP BY` is semantically neutral
    (cannot change the result) and is **not** a correctness requirement. The proposed cause
    (Mondrian segment-cache keying) is consistent with Mondrian segment-cache behavior;
    etiology not independently verified.
  - *Evidence:* Appendix A.1 (`"time_by_day"."the_year" = 1997` in `WHERE` and
    `"time_by_day"."the_year"` in `GROUP BY`), Section 2.3 S2, Section 3.2 P1.
  - *Status:* Normative claim **VERIFIED** (standard SQL relational semantics); segment-cache
    etiology **not independently verified**.
  - *Spec impact:* Updated 3.2 P1 (`[v1.2]`) and replaced the "P1 invariant (binding)" rule in
    5.3.3 (`[v1.2]`): the binding requirement is that each page member contributes its `WHERE`
    predicate; keeping the page level in `GROUP BY` is optional (retained in the template for
    capture fidelity, not required for correctness — page-filtered parity vectors G6 and P3
    enforce correctness).

- **E2 — Empty-set semantics: every aggregate over zero contributing facts equals `null`.**
  - *Claim:* Contrary to the v1.1 text, the cockpit's memory engine returns `null` (an empty
    cell) for **every** aggregate with zero contributing facts — including `distinctCount` and
    row-count measures — while a real numeric sum of `0` (over ≥1 contributing fact) stays `0`.
    Consequently, eazyBI's live `nullif(coalesce(count(distinct X), 0), 0)` wrapper expresses
    the exact cockpit semantics on empty sets. (eazyBI's `MAX` sentinel collision on
    all-negative non-empty sets remains a divergence that the cockpit does **not** replicate;
    2.6 item 2.)
  - *Evidence:* `src/lib/cube/eval-cell.ts:108-130` (`readAggValue`): `!agg` → `null` (line 109);
    `distinctCount` → `null` when `agg.distinct` is missing or empty (`size === 0`), else `size`
    (lines 110–112); numeric aggregates (`sum`, `avg`, `min`, `max`) → `null` when
    `agg.count === 0` (line 113); `v === 0 ? 0 : v` keeps a real sum of `0` as `0` (line 129).
    Missing distinct values (`vid < 0`) are skipped during accumulation
    (`src/lib/cube/eval-cell.ts:497-500`); the root cause is upstream —
    `fact-index.ts:767-769, 790-792` interns a distinct value only when `readText(...) !== null`,
    so a missing/empty source value contributes nothing to the distinct set (`[v1.3]` verified).
    Captured live eazyBI SQL: Section 2.6, Appendix C.1.
  - *Status:* **VERIFIED** (against current source).
  - *Spec impact:* Updated 2.6 item 1, 3.1 G8, and 5.3.8 (`[v1.2]`). Consequence for the SQL
    path: `GROUP BY` never emits an empty group, so "no facts" = no row = `null` cell by
    construction. The explicit empty-combination path is `showEmpty` `LEFT JOIN` (5.3.4) — there,
    empty combinations must render `null` explicitly, and any per-combination aggregate (as well
    as `distinctCount` over groups whose column values are all `NULL`, or ungrouped 0-row grand
    totals) must use the `nullif(coalesce(...), 0)` style, never bare `count()`.

- **E3 — (missing from surviving review).**
  - E3 of the original review did not survive; the remaining findings retain their in-file
    numbering (`E1`, `E2`, `E4`) as listed. No finding was fabricated to fill the gap.

- **E4 — Member order is not `ORDER BY key`: `fixedMembers` → first appearance (day-sorted events) → `(none)` last.**
  - *Claim:* eazyBI's S1 level enumeration (`ORDER BY` member key) does not match the cockpit's
    memory engine. For non-time dimension levels, the cockpit's canonical member order is:
    (a) `fixedMembers` (schema-fixed list from `d.members ?? meta?.members`, in that order, only
    if present in data), then (b) remaining members in order of **first appearance** in the
    chronologically day-sorted event list, then (c) `(none)` (`__NONE__`) last if present. Time
    levels are not covered by that non-time loop: `Wochentag` uses `WEEKDAY_MEMBERS`
    (`Mo..So`, matching `extract(isodow from event_date) ASC`), and all other time levels
    (`Jahr`, `Quartal`, `Monat`, `Tag`, `IsoJahr`, `IsoWoche`, `Zeit`) follow first appearance in
    the day-sorted event list — i.e., ascending on the derived chronological level value (year
    `1997`, `1998`; month `1..12`; …), which the SQL path gets from plain `ASC` on the derived
    level expression.
  - *Evidence:* `src/lib/cube/fact-index.ts:625, 639` (`fixedMembers` populated from
    `d.members ?? meta?.members`), `803-805` (day-sorting of `events`), `822-855` (non-time
    canonical order: `seenOrder` at `827-837`, `fixedMembers` at `841-848`, remaining
    `seenOrder` at `849-854`, `NONE_MEMBER_KEY` last at `855`), `872-888` (time-level canonical
    order: `WEEKDAY_MEMBERS` for `Wochentag`, `seenOrder` for all other `TIME_LEVEL_KEYS`);
    `src/lib/cube/schema.ts:38, 103` (`NONE_MEMBER_KEY = "__NONE__"`, `WEEKDAY_MEMBERS`).
  - *Status:* Memory-engine ordering **VERIFIED** (against current source); SQL ranking
    mechanism below is **DESIGN** (enforced by the 3.4 / 5.10 parity harness).
  - *Spec impact:* Updated 2.3 S1, 2.5 (`compareSiblingsByOrderKey` row), 3.2 common-law
    ordering, and 5.3.3 `ORDER BY` clause (`[v1.2]`). Consequence for the SQL path (**DESIGN**):
    `ORDER BY` must rank row-level members by canonical order — time levels: plain `ASC` on the
    derived chronological/isodow level expression; non-time dimension levels: `fixedMembers`
    rank, then first appearance (expressible as `MIN(event_date)` per member over the fact view),
    then `(none)` last. Suggested mechanism (**DESIGN**, parity-harness enforced): join each row
    level to its canonically ordered member list (the S1 enumeration, ordered canonically), or
    emit a `CASE`/`VALUES` rank expression when the level has a small `fixedMembers` list.

### 8.2 Open owner decision D1 — shape of the executor seam

**Decision:** choose the boundary between the shared cube pipeline and the pluggable executors
(`memory` vs. `sql`) before Phase 0 refactoring begins.

- **(a) GRID SEAM (current 5.1 design):** the executor returns the raw aggregation grid
  (`ExecutorGrid`: row × column × measure values, bounded by `maxCells = 40 000`); **all**
  shaping (row filters, `hideEmpty`, Top/Bottom-N + `"All others"`, sort, limit, calculated
  measures, totals, `cellFormats`) runs once, app-side, in the shared `shapeResult` over
  `GridReader`.
  - *Pros:* single shaping implementation; golden byte-parity by construction; SQL executor stays
    small (`GROUP BY` only); every feature stays reachable identically over all three ways.
  - *Cons:* the full aggregation grid is materialized in Node memory (bounded by
    `CUBE_LIMITS.v2.maxCells = 40 000` — acceptable).
- **(b) RESULT SEAM:** the executor returns the fully shaped `CubeResult` (SQL performs Top-N,
  `"All others"`, totals, formatting).
  - *Cons:* two shaping implementations to keep in permanent parity; calculated measures,
    `"All others"` re-aggregation, and `cellFormats` are not cleanly expressible in SQL → the
    seam degenerates into option (a) plus a dead SQL-side shaping path. Rejected unless the owner
    shows a hard constraint.
- **(c) STAGE SEAM:** only the cell-reader/evaluator inside the existing engine is swapped; no
  `GridReader` / `shapeResult` extraction.
  - *Cons:* the SQL path still has to drive the v1/v2 axis machinery built for in-memory columnar
    data (`CubeIndex`); larger invasive change to the stable engine; weaker isolation for the new
    executor.

**Recommendation:** **(a) GRID SEAM** — it is what eazyBI itself proves works (SQL does the
`GROUP BY`, the wrapper does the shaping — Sections 2.2, 2.9), it is the minimum behavior-neutral
refactor (Phase 0 extracts `GridReader`/`shapeResult` and `npm run golden:check` proves zero
diff), and it keeps the Section 5.10 parity harness as the permanent comparison apparatus.

> **OWNER DECISION [v2.0 — DECIDED 2026-12-15]:** **(a) GRID SEAM** approved by product owner. Phase 0 unblocked.

---

## 9. Improvement potential & technology alternatives (audit, v1.4)

This section audits the reverse-engineering evidence from Private eazyBI 9.1.1 (forked Pentaho
Mondrian `9.0.0.0-TESTNONE` + Ruby `eazy_cube` wrapper over PostgreSQL) against spec v1.3 and the
binding constraints of 1.3 (`CLAUDE.md`). Its purpose is twofold: (1) inventory every concrete
improvement opportunity revealed by the RE beyond Sections 1–8 and issue an explicit
**ADOPT / DEFER / REJECT** verdict for each, and (2) evaluate and decide the full technology
options space (A–G, explicitly including Mondrian/eazyBI-as-service) so the owner has a binding
decision log and prioritized extension sequence. Where this audit refines or proposes a change to
Sections 1–8, it states so explicitly rather than silently overriding earlier text; newly proposed
mechanisms not yet implemented in code are marked **DESIGN**.

### 9.1 Improvement potential (from the RE)

#### A. Mondrian fork additions & hardened core

1. **`ClickHouseDialect` & `DerbyDialect` (multi-dialect SQL abstraction)**
   - *Evidence:* `eazybi_reverse\MONDIAN_FORK_DIFF.md` §5.2; `decompiled\mondrian\mondrian\spi\impl\ClickHouseDialect.java` (35-line JDBC dialect wrapper quoting literals and enabling multi-value `IN`); spec 2.9, 4.2.
   - *Benefit:* Signals the industry direction (SQL-first ROLAP over warehouse engines) and shows how thin a dialect adapter is if a second SQL target is ever added.
   - *Cost / risk:* Building a multi-dialect SQL abstraction layer up front adds indirection in `exec/sql/render.ts` for a second database that does not exist (violates YAGNI, 1.3.5).
   - *Verdict:* **REJECT** — keep `exec/sql/render.ts` pure PostgreSQL SQL (4.2). Introduce a dialect seam only if a non-Postgres SQL warehouse is ever formally approved.

2. **Lookup-cube feature (`LookupCubeFunDef` / `LookupCubeContext` / `BatchLoader`)**
   - *Evidence:* `eazybi_reverse\MONDIAN_FORK_DIFF.md` §5.2, §6; `decompiled\mondrian\mondrian\olap\fun\LookupCubeFunDef.java`; `FastBatchingCellReader` hooks (spec 2.2, 2.3 S4).
   - *Benefit:* Enables cross-cube KPIs inside one table (e.g., dividing Ticket count by Headcount or Billing cube measures) without duplicating fact tables or implementing multi-fact virtual cubes (Finding B, 2.3 S4).
   - *Cost / risk:* Breaks the single-cube `ExecutorInput.cube` contract (5.1.1), complicates `cubeScope` security (requires scope intersection across two cubes and strict per-person leakage checks), and adds cross-cube batching complexity. On `pg` sources, a PostgreSQL `VIEW` joining two tables already satisfies most cross-fact cases without engine changes.
   - *Verdict:* **DEFER** — **Trigger to reopen:** a concrete business KPI requires combining measures from two distinct cubes in a single grid and cannot be solved via a Postgres `VIEW` source or paired `QueryCube` widgets on one report.

3. **Slimmed calendar schedule framework (`util/*Schedule`, `ScheduleUtil`)**
   - *Evidence:* `eazybi_reverse\MONDIAN_FORK_DIFF.md` §5.2, §6; `decompiled\mondrian\mondrian\util\ScheduleUtil.java` (`DailyDateSchedule`, `WeeklyDateSchedule`, `MonthlyByDayDateSchedule`, `MonthlyByWeekDateSchedule`, `OnceTimeSchedule`).
   - *Benefit:* In-app calendar scheduling for periodic pre-agg rebuilds (5.8.2) or report generation.
   - *Cost / risk:* Duplicates the external production scheduler already tracked in `CLAUDE.md` ("Open decisions") and already patterned by `POST /api/reports/generate` + `REPORTS_TOKEN` and `POST /api/cubes/agg/build` + `CUBE_AGG_TOKEN` (5.8.2); an in-process scheduler also breaks under multi-instance deployment.
   - *Verdict:* **REJECT** — keep `POST /api/cubes/agg/build` driven by the external scheduler plus debounced post-refresh hooks (5.8.2).

4. **Formatter allow-listing (`FormatterFactory`) & the 13 built-in formatter classes**
   - *Evidence:* `eazybi_reverse\MONDIAN_FORK_DIFF.md` §4.2, §4.4, §6; `decompiled\mondrian\mondrian\rolap\format\FormatterFactory.java:78-101` (`checkCellFormatterAllowed`, `isClassNameAllowed`, `scriptEnabled=false`); 13 classes in `decompiled\extensions\com\eazybi\mondrian\formatter\` (`Bytes`, `DaysHoursMinutes`, `Minutes`, `Seconds`, `Number`, `String`, `HTML`, `Markdown`, `Markup`, `SparkArea`, `SparkBar`, `SparkColumn`, `SparkLine`); cockpit `MEASURE_FORMAT_KINDS` (`src/lib/cube/schema.ts:18-28`) and `FORMAT_TONES` (`src/lib/cube/query.ts:259`); spec 2.5, 2.7.
   - *Benefit:* Security hardening (eliminating arbitrary formatter classloading / script RCE) is already satisfied **by construction** in the cockpit's closed enums. Among the 13 formatter types, `Bytes`/`Seconds` duration presets and inline SVG sparklines (`Spark*`) represent small UX extensions beyond `schema.ts`'s existing `durationHours`/`durationDays`/`durationHm`.
   - *Cost / risk:* `HTMLFormatter`/`MarkdownFormatter`/`MarkupFormatter` introduce XSS surfaces and violate `CLAUDE.md`'s rule against rendering report/model content as HTML. Closed-enum `bytes`/`durationSeconds` presets and pure-SVG numeric sparklines are low risk but outside Phases 0–3 scope.
   - *Verdict:* **REJECT** `HTML`/`Markdown`/`Markup` formatters (security/XSS, `CLAUDE.md`); **DEFER** `bytes`/`durationSeconds` presets and pure-SVG sparkline column rendering — **Trigger to reopen:** a cube carries byte/second metrics (e.g., infrastructure telemetry) or report authors request inline sparkline columns after Phase 3.

5. **Skip-functions (`BuiltinFunTable.parseSkipFunctions`, `olap.fun.skipJavaFunDefs="Now,Date"`)**
   - *Evidence:* `eazybi_reverse\MONDIAN_FORK_DIFF.md` §4.4, §6; spec 1.2 (`time.ts` pure UTC + injectable `today`), 2.5, 5.1.1, 5.3.7.
   - *Benefit:* Blocking direct wall-clock functions prevents non-deterministic results across timezones and test runs.
   - *Cost / risk:* Zero cost — `expr.ts` is already a closed allowlist with no wall-clock access, and `ExecutorInput.today` (5.1.1) injects the reference day deterministically.
   - *Verdict:* **ADOPT (invariant formalized in Phase 0/3, Sections 5.1 / 5.6)** — never add wall-clock functions reading `Date.now()` to `expr.ts` or CQL; any future "current date/period" helper must consume the injected `today` parameter so golden masters and parity tests remain 100% deterministic.

6. **`FormatAwareFunDef` (`MinMaxFunDef` format propagation)**
   - *Evidence:* `eazybi_reverse\MONDIAN_FORK_DIFF.md` §5.2, §6.
   - *Benefit:* Automatically propagates formatting metadata through `min()`/`max()` calls.
   - *Cost / risk:* Unnecessary AST type/format propagation complexity; calculated measures in `CubeQueryV2` already declare an explicit `format?: MeasureFormat` (`src/lib/cube/query.ts:631`), and `expr.ts` operates purely on `number | null`.
   - *Verdict:* **REJECT** (YAGNI, 1.3.5).

7. **Per-query profiling & SQL plan telemetry (`@profiling`, `log_sql_queries`, `meta`)**
   - *Evidence:* `eazybi_reverse\CUBE_ENGINE_ARCHITECTURE.md` §3.1, §3.3 (`log_sql_queries`, `profiling_results`); `eazybi_reverse\MDX_TO_SQL_CAPTURE.md` §9 (`[mondrian.profiling] enable="system_admin"`); spec 5.1.1, 5.7.1, 5.9.1, 7.3 R3.
   - *Benefit:* Exposing structured execution telemetry (`executor`, `aggUsed`, `elapsedMs`, plus admin-only compiled `SqlPlan` summary — table/agg route, group-by columns, never parameter values) makes slow `pg` queries diagnosable and directly feeds R3 pre-agg sizing (7.3).
   - *Cost / risk:* Low risk if strictly admin-gated (`isAdmin(user.role)`) and restricted to identifiers/timings (never parameter literals or raw rows, per 5.9.1 and 1.3.11).
   - *Verdict:* **ADOPT** (**DESIGN**, Phase 1/2, Sections 5.1.1 / 5.7.1 / 7.3 R3) — keep `meta: { source, aggUsed, elapsedMs }` on all v1 query responses and add an admin-only diagnostic plan summary in structured JSON logs (`event: "cube.sql.execute"`) / optional admin `debugPlan` inspection.

8. **`FastBatchingCellReader`-style secondary SQL batching for out-of-grid formulas**
   - *Evidence:* `eazybi_reverse\MONDIAN_FORK_DIFF.md` §5.2 (`BatchLoader`), §6 (`FastBatchingCellReader`); spec 2.2, 5.1.1; cockpit `src/lib/cube/eval-cell.ts:7-12` (on-demand inverted-index lookups for `tuple()`, `prevPeriod()`, `shift()`, `parent()`).
   - *Benefit:* Allows calculated measures referencing slices outside the visible `(rowTuple, colTuple)` grid (e.g., `prevPeriod` for the first displayed period or `tuple(m, Dim="X")` for an unplaced dimension) to run on `pg` sources without loading raw facts.
   - *Cost / risk:* Non-trivial SQL batch planner; under D1 option (a) Grid Seam, in-grid formulas work immediately from `ExecutorGrid`, while out-of-grid references require extra SQL queries.
   - *Verdict:* **DEFER** — in Phase 1, compile in-grid calculated measures over `ExecutorGrid` and fail loudly with `E_NOT_SUPPORTED` (5.2) when a `pg` query contains out-of-grid `tuple()`/`shift()`/`parent()` references. **Trigger to reopen:** production `pg` reports need cross-slice `tuple()`/`shift()` formulas that cannot be covered by widening the fetched time window.

#### B. eazyBI wrapper semantics (query types, axis modifiers, drill-across, UDFs)

9. **`validate_calculated_member` → `validateOnly: true` on `/api/v1/cubes/{cubeId}/query` & MCP**
   - *Evidence:* `eazybi_reverse\MDX_TO_SQL_CAPTURE.md` §5.4 (`validate_calculated_member` compiles and checks a formula without returning a report grid); cockpit `/api/mdx/execute` already supports `validateOnly: true` (`CLAUDE.md`), while spec 5.7.1 does not yet specify it on `/api/v1/cubes/{cubeId}/query`.
   - *Benefit:* Lets the Phase 3 editor CQL panel, API clients, and MCP LLM agents validate CQL or `CubeQueryV2` JSON (schema, calculated formulas, pre-flight limits 5.3.6) before running heavy SQL against Postgres.
   - *Cost / risk:* Minimal (~20 lines in `src/lib/api/cubes.ts`, read-only, LOW risk under 1.3.3, zero new endpoint).
   - *Verdict:* **ADOPT** (**DESIGN**, Phase 3, Sections 5.7.1–5.7.3) — add optional `validateOnly?: boolean` to `POST /api/v1/cubes/{cubeId}/query` and the `cube_query` MCP tool, returning `{ valid: true, normalizedQuery }` or a typed `CubeQueryError` (5.2).

10. **`search_members` / `fuzzy_lookup_members` (server-side high-cardinality member picker)**
    - *Evidence:* `eazybi_reverse\MDX_TO_SQL_CAPTURE.md` §5; `eazybi_reverse\CUBE_ENGINE_ARCHITECTURE.md` §3.4 (`query_search_members`, `query_fuzzy_lookup_members`); `forkdiff\udf_catalog.csv:71-72` (`SearchHierarchyMembers`, `SearchLevelMembers`); cockpit `src/app/api/cubes/[cubeId]/members/route.ts` and spec 5.3.4 / 5.7.1 (`CUBE_LIMITS.filterMembers = 300`).
    - *Benefit:* Small in-memory cubes return all members to the browser for client-side filtering; on large `pg` cubes, dimensions with > 300 distinct members (e.g., Customer, Product, Ticket ID) are truncated at the 300-member picker cap, making tail members unselectable without server-side search.
    - *Cost / risk:* Small parameterized `SELECT DISTINCT ... WHERE ... ILIKE $1 LIMIT $2` query in `exec/sql/` behind `cubeScope` + `perPerson` gates (LOW risk, read-only, three-ways exposed). Not needed until a `pg` cube actually exceeds 300 members on a filterable dimension.
    - *Verdict:* **DEFER** — **Trigger to reopen:** first `pg` cube with a filterable dimension exceeding `CUBE_LIMITS.filterMembers = 300` distinct members.

11. **`drill_through_dimension_level` & dead `pages` query types**
    - *Evidence:* `eazybi_reverse\MDX_TO_SQL_CAPTURE.md` §5.8 (500 `NoMethodError` when `level` omitted, quirk #14), §5.11 (`pages` whitelisted but unimplemented → 500, quirk #13); cockpit `src/lib/cube/query.ts:461` (`drilledLevel`) and `hierarchy.ts`.
    - *Benefit:* None beyond existing native v2 hierarchy drill (`drilledLevel` / `drillIntoLevel`).
    - *Cost / risk:* Redundant endpoint surface and unnecessary complexity.
    - *Verdict:* **REJECT** (already natively modeled in `CubeQueryV2`; never ship dead/unimplemented types, 2.8 #13/#14).

12. **Axis modifiers: `top_percent` / `top_sum` / `bottom_percent` / `bottom_sum` and `filter.others`**
    - *Evidence:* `eazybi_reverse\MDX_TO_SQL_CAPTURE.md` §5.6(b)–(c), Appendix A.2 (`extreme` supports `top_count`/`top_percent`/`top_sum` + `bottom_*`; `filter` supports `"others": true`); cockpit `src/lib/cube/query.ts:582-594` (`top` currently supports count `n` + `others: true`, not percent/sum or `rowFilters` `"All others"`).
    - *Benefit:* Enables Pareto reports ("Top 80% of ticket volume + All others") and threshold-filtered `"All others"` rollups.
    - *Cost / risk:* Purely app-side in `shapeResult` under Grid Seam (D1), zero SQL change and zero golden regression risk if strictly opt-in fields on `CubeQueryV2`.
    - *Verdict:* **DEFER** — **Trigger to reopen:** product owner or report authors request Pareto (`top_percent`/`top_sum`) or filtered `"All others"` views after Phase 1.

13. **Drill-across placeholder mode (`drilled_into_from` + `$hidden_all_member`)**
    - *Evidence:* `eazybi_reverse\MDX_TO_SQL_CAPTURE.md` §5.7, §7 quirk #18, Appendix A.5 (`CrossJoin(<measure>, [Hier].[$hidden_all_member])`, 500 `DupHierarchiesInTuple` on same-hierarchy tuples, silent empty results on `pv_drilled1`/`pv_drilled2`).
    - *Benefit:* None — eazyBI only needed this string-rewriting hack to encode drill breadcrumbs inside MDX axes.
    - *Cost / risk:* Fragile, error-prone, and redundant with the cockpit's native multi-dimension `CubeQueryV2` axes (`rows`/`columns` up to 4 dims) and `hierarchy.ts` drill state.
    - *Verdict:* **REJECT** (confirms 2.8 #18 and Appendix A.5).

14. **UDF catalogue (`com.eazybi.mondrian.udf.*` — 116 classes, ~78 function names) evaluated for `expr.ts`**
    - *Evidence:* Appendix C.2; `eazybi_reverse\forkdiff\udf_catalog.csv` (all 78 names); cockpit `src/lib/cube/expr.ts:38-75` (already implements `abs`, `min`, `max`, `round`, `floor`, `ceil`, `coalesce`, `nonzero`, `clamp`, `if`, `isEmpty`, `tuple`, `prevPeriod`, `shift`, `parent`, `cumulative`, `movingAvg`) and `src/lib/cube/query.ts:225-243` (`CALC_FNS_V2`: `pctOfTotal`, `cumulative`, `prev*`, `monthAgo*`, `yearAgo*`, `stat*`, `linearTrend`, `emptyAsZero`).
    - *Breakdown and verdicts by UDF family:*
      - **Already covered in `expr.ts` / `CALC_FNS_V2` / `time.ts`:** `NonZero` (`nonzero`), `CumulativeSum` (`cumulative`), `DefaultContext`/`CurrentTuple` (`tuple`), `PreviousPeriods`/`FuturePeriods` (`prevPeriod`/`shift` + `RELATIVE_TIME_IDS`) — no action needed.
      - **Pure numeric period-length & row-relative helpers (`DateDiffWorkdays`/`DateDiffDays` reduced to `periodDays()` / `periodWorkdays()`, plus `PreviousRowValue` → `prevRow(expr)`):**
        - *Benefit:* Purely numeric (`number | null`, no `Date` value type needed in `expr.ts`), deterministic UTC via `time.ts`; directly solves operational KPIs such as "tickets per workday" across uneven months/quarters or row-to-row deltas inside custom formulas.
        - *Cost / risk:* Small, sandboxed additions to `expr.ts`; outside Phases 0–3 scope.
        - *Verdict:* **DEFER** — **Trigger to reopen:** concrete report KPI needs workday-normalized averages (`periodWorkdays()`) or formula-level row offsets beyond `CALC_FNS_V2.prev`.
      - **Arbitrary date-parsing / date-type / wall-clock UDFs (`DateParse`, `Date`, `Now`, `DateAddDays`, `DateAddWorkdays`, `DateBetween`, `DateCompare`, `DateToTimestamp`, `TimestampToDate`, `AnyDateInPeriod`, `DateInPeriod`, `DateMembersBetween`, `StartDate`, `MiddleDate`, `NextStartDate`, etc.):**
        - *Cost / risk:* Forces a multi-type (`Date` + `string` + `number`) expression runtime, fuzzy date parsing (`jchronic`), and wall-clock non-determinism; `timeFilter` + 9 `RELATIVE_TIME_IDS` in `time.ts` already cover declarative period filtering safely.
        - *Verdict:* **REJECT** (YAGNI 1.3.5, determinism invariant).
      - **Exception swallowing (`CatchException`):**
        - *Cost / risk:* Masks broken formulas silently, violating the cockpit's "fail loudly" rule (2.8); `isEmpty(x)` / `coalesce(...)` already handle empty cells explicitly.
        - *Verdict:* **REJECT**.
      - **Viewer-identity UDFs (`CurrentUser`, `CurrentUserName`, `CurrentUserEmail`):**
        - *Evidence:* `eazybi_reverse\CUBE_ENGINE_ARCHITECTURE.md` §3.3 (`$current_user*` DEFINE PARAMETERS); `forkdiff\udf_catalog.csv:16-18`.
        - *Cost / risk:* Privacy and security hazard (`CLAUDE.md` works-council / per-person rules, 1.3.3); formulas must never inspect viewer identity or embed user PII. Scoping stays strictly server-side in `cubeScope` (2.7, 5.3.5).
        - *Verdict:* **REJECT**.
      - **MDX set/member/string/annotation/utility UDFs (`ConstantValue`, `ConstantColumnValue`, `CachedMember`, `NamedSet`, `*ChildrenSet`, `DescendantsSet`, `getMember*ByKey`, `getLinkedMember*`, `AllProperties`, `ExtractString`, `StringInCSV`, `Titleize`, `IsNumber`, `getAnnotation`, `getProperty`, `get*`, `Sleep`, `Profiling`, `StoredMeasures`):**
        - *Cost / risk:* `Sleep` is a DoS primitive; `Constant*Value`/`CachedMember` are workarounds for Mondrian's slow re-evaluation (already solved by `eval-cell.ts` `exprSignature` memoization, `expr.ts:703`); `ExtractString`/`StringInCSV` widen `expr.ts` into string/regex manipulation (label regex filtering already exists safely via `isSafeRegexPattern` in `rowFilters`, `query.ts:271`); set/annotation UDFs are MDX-specific artifacts.
        - *Verdict:* **REJECT** (`SparklineData` deferred separately under item 4 as a typed visual option, never as a formula string).

#### C. RAG / pre-aggregation subsystem details (gaps beyond 2.4 / 5.8)

15. **Mandatory `Team` scope bit in super-set matching & auto-inclusion in `agg_*` (security hardening)**
    - *Evidence:* Spec 5.3.5 (`WHERE team_col IN ($...)` for non-null `teams`), 5.8.1 (`agg.levels`), 5.8.2 ("agg is unscoped and is only read through the scope-predicated query path"), 5.8.3 (requirement bits currently list row/column/page/filter levels, without naming the server-injected `teams` scope).
    - *Benefit:* Prevents a severe latent bug where a team-scoped query matches an agg table that omitted the `team` column (either failing with an invalid column error or risking a cross-team leak). Auto-including the cube's `team` column in the agg builder guarantees scoped queries still achieve `MATCH`.
    - *Cost / risk:* Trivial (~10 lines in 5.8.1/5.8.3); mandatory for security parity (3.4, 5.5).
    - *Verdict:* **ADOPT** (**DESIGN**, proposed hardening to 5.8.1 / 5.8.3, Phase 2) — non-null `input.teams` MUST set the `Team` level bit in the query requirement bitmask, and the agg builder auto-includes the cube's mapped `team` column when present.

16. **`timeFilter` day-level requirement bit in super-set matching**
    - *Evidence:* Spec 5.3.7 (`timeFilter` filters `event_date` day bounds), 5.8.3 (requirement bits list row/column/page/filter levels, omitting `timeFilter`); `eazybi_reverse\MDX_TO_SQL_CAPTURE.md` §6.6 (any uncovered predicate forces `NO MATCH`).
    - *Benefit:* Prevents silent wrong answers if a query carries mid-month/mid-week `timeFilter` bounds against a coarser-grain agg table (e.g., month-only agg).
    - *Cost / risk:* Trivial (~5 lines in 5.8.3).
    - *Verdict:* **ADOPT** (**DESIGN**, proposed hardening to 5.8.3, Phase 2) — any query with a `timeFilter` MUST set the `Time:Zeit` (day-level) requirement bit (forcing `NO MATCH` → fact SQL unless the agg covers day grain or bounds are proven to align to a coarser covered level).

17. **`source_refresh` stamp stability (fixing the latent `now()` stale-stamp pitfall)**
    - *Evidence:* Spec 5.3.1 (`asOf` = `to_char(now(), ...)` at load time **plus** `source_refresh`), 5.8.3 (`current source stamp !== source_stamp` → `E_AGG_STALE`).
    - *Benefit:* If `source_stamp` included query-time `now()`, every query would mismatch `cube_agg_registry.source_stamp` and permanently degrade to `E_AGG_STALE`. Separating display `asOf` from a stable `source_stamp = "${def.updatedAt}|${source_refresh.refreshed_at}|${source_refresh.row_count}"` makes stamp invalidation deterministic and actually usable.
    - *Cost / risk:* Zero extra cost; prevents a broken Phase 2 acceptance gate.
    - *Verdict:* **ADOPT** (**DESIGN**, proposed clarification to 5.3.1 / 5.8.3, Phase 2).

18. **Zero-downtime versioned agg table swap + `42P01` single fallback (refining 5.8.2 `DROP`+`RENAME`)**
    - *Evidence:* Spec 5.8.2 step 3 (`DROP TABLE IF EXISTS <old>; ALTER TABLE <staging> RENAME TO <old-name>`); `eazybi_reverse\CUBE_ENGINE_ARCHITECTURE.md` §3.3 (`rescue_and_retry` on transient schema reload errors).
    - *Benefit:* Building `agg_<cube>_<ver>` (monotonically versioned table name), verifying totals (5.8.2 step 2), atomically flipping `cube_agg_registry.table_name` in one `UPSERT`, and dropping the superseded table afterward eliminates `AccessExclusiveLock` contention on concurrent readers and eliminates `42P01 undefined_table` race windows during rebuilds. Adding a single-retry fallback to fact SQL (logging `E_AGG_STALE`) if an in-flight query ever hits `42P01` on a dropped old version makes swaps completely seamless.
    - *Cost / risk:* Same code footprint as `DROP`+`RENAME` (actually simpler because no staging rename is needed); keeps the exact pre-swap total-check invariant of 5.8.2.
    - *Verdict:* **ADOPT** (**DESIGN**, proposed refinement to 5.8.2 / 5.8.3, Phase 2 — see D3 in 9.3).

19. **Zero-size & poor-compression agg guard (`AggTableZeroSize`)**
    - *Evidence:* `eazybi_reverse\decompiled\mondrian\mondrian\rolap\aggmatcher\AggTableManager.java:142-146` (`if (aggStar.getSize() > 0L) star.addAggStar(aggStar) else warn AggTableZeroSize`); `eazybi_reverse\MDX_TO_SQL_CAPTURE.md` §6.2; spec 5.8.1–5.8.2, 7.3 R3.
    - *Benefit:* Avoids activating an empty agg table or a high-cardinality agg table whose row count barely shrinks the fact table (no speedup, wasted storage).
    - *Cost / risk:* Trivial check on `row_count` vs. `source_rows` already stored in `cube_agg_registry` (5.8.1).
    - *Verdict:* **ADOPT** (**DESIGN**, Phase 2, Sections 5.8.2 / 7.3 R3) — refuse activation when `row_count === 0` (on non-empty facts, already caught by total check) and emit a structured WARN (`event: "cube.agg.build"` with `compressionRatio`) when compression fails the R3 threshold.

20. **Multiple agg tables per cube + smallest-agg selector (`AggStar.getSize()` / `ChooseAggregateByVolume`)**
    - *Evidence:* `eazybi_reverse\decompiled\mondrian\mondrian\rolap\aggmatcher\AggStar.java:144-146`; `AggregationManager.java:218-228` (iterates `star.getAggStars()` ordered by size/volume); spec 5.8.1 ("one agg table per cube in v1 (YAGNI)").
    - *Benefit:* Supports cubes with two disjoint hot query patterns (e.g., `Time × Queue` and `Time × Product`) where a single union agg table explodes in row count.
    - *Cost / risk:* Multiplies DDL/build/registry complexity before we have measured whether one agg per cube suffices (YAGNI 1.3.5).
    - *Verdict:* **DEFER** — **Trigger to reopen:** R3 benchmark (7.3) or a production `pg` cube shows disjoint query workloads whose union agg achieves < 3× compression; then widen `cube_agg_registry` PK to `(cube_id, agg_name)` and pick the matching agg with minimum `row_count`.

21. **Exact-grain `GROUP BY` elision (`rollup[0]` flag) & `distinctCount` over exact/rollable agg grain**
    - *Evidence:* `eazybi_reverse\decompiled\mondrian\mondrian\rolap\agg\AggregationManager.java:224-253` (`rollup[0]`, `distinctMeasureBitKey`); `AggStar.java:94-110, 160-168` (`rollableLevelBitKey`, `select`); spec 5.3.8, 5.8.1.
    - *Benefit:* Skipping `GROUP BY` on exact-grain agg hits avoids a Postgres hash-aggregate; exact-grain `distinctCount` matching could accelerate distinct-count queries on a single fixed grain.
    - *Cost / risk:* Subtle correctness preconditions for `distinctCount` rollability (functional dependency, no ignored columns, no uncollapsed FKs); marginal benefit of `GROUP BY` elision on already-small agg tables.
    - *Verdict:* **DEFER** — keep `GROUP BY` uniform and exclude `distinctCount` from agg tables in Phase 2 (5.3.8). **Trigger to reopen:** `cube:bench` (5.10.3) shows exact-grain hash-agg overhead or a production `pg` `distinctCount` query breaches `CUBE_SQL_TIMEOUT_MS` on fact SQL.

22. **`DefaultRules` automatic `agg_<fact>` prefix discovery**
    - *Evidence:* `eazybi_reverse\decompiled\mondrian\mondrian\rolap\aggmatcher\AggTableManager.java:134-137`; `eazybi_reverse\MDX_TO_SQL_CAPTURE.md` §6.2; spec 2.4.7, 2.8 #2.
    - *Benefit:* None in a declarative system; risks silently binding stray database tables.
    - *Cost / risk:* Violates explicit schema governance and stamp-based freshness guarantees (5.8.3).
    - *Verdict:* **REJECT** (confirms 2.4.7).

#### D. Security, runtime property set & error behavior

23. **DB-level read-only transaction enforcement + `SET LOCAL statement_timeout` in `exec/sql/`**
    - *Evidence:* Spec 2.5 (`rolap.queryTimeout`), 2.7, 5.9.1 ("only `SELECT`", `statement_timeout = CUBE_SQL_TIMEOUT_MS`); `src/lib/db/pool.ts` (shared `pg` pool also used for writes/migrations/agg DDL).
    - *Benefit:* Wrapping every query-path and drill-through statement in `BEGIN TRANSACTION READ ONLY; SET LOCAL statement_timeout = ...; <SELECT>; COMMIT;` guarantees two invariants at the PostgreSQL engine level with zero extra containers or credentials: (a) DML/DDL is impossible even if a compiler bug ever occurred, and (b) `statement_timeout` is transaction-scoped so it can never leak onto another pooled connection.
    - *Cost / risk:* Negligible overhead (sub-millisecond on local/LAN Postgres) and strict defense-in-depth. A separate read-only DB role (`CUBE_READ_DATABASE_URL`) is an optional further step.
    - *Verdict:* **ADOPT** `BEGIN READ ONLY` + `SET LOCAL statement_timeout` (**DESIGN**, Phase 1, Section 5.9.1 — see D4 in 9.3); **DEFER** separate `CUBE_READ_DATABASE_URL` credential (**Trigger:** security audit or external DWH separate from the app DB).

24. **JVM-style memory monitor (`NotificationMemoryMonitor`), client-controlled `X-Request-Timeout`, and SQL result-grid cache (`X-Mondrian-Clear-Cache`)**
    - *Evidence:* `eazybi_reverse\CUBE_ENGINE_ARCHITECTURE.md` §3.1, §3.3, §6 (`NotificationMemoryMonitor`); `eazybi_reverse\MDX_TO_SQL_CAPTURE.md` §1; spec 1.2 (32-entry `CubeIndex` LRU), 2.5, 5.3.3, 5.9.1–5.9.2.
    - *Benefit / cost:* `CUBE_LIMITS` (`maxCells = 40 000`, `maxRows = 1000`, 50 k CSV cap) + streaming batch abort (5.3.3) already bound Node.js memory deterministically without a JVM-style heap monitor; letting clients raise `X-Request-Timeout` weakens DoS protection; Postgres shared buffers + `agg_*` already cache hot data, so adding a second app-side SQL result cache before measuring concurrency adds invalidation risk (especially across `cubeScope` teams).
    - *Verdict:* **REJECT** memory monitor and client-controlled timeout (confirms 2.5); **DEFER** stamp-and-scope-keyed SQL result-grid cache — **Trigger to reopen:** production or `cube:bench` load shows concurrent identical dashboard queries saturating `DATABASE_POOL_MAX`.

25. **Silent vs. loud error behavior (audit confirmation of 2.8 / 5.2)**
    - *Evidence:* `eazybi_reverse\MDX_TO_SQL_CAPTURE.md` §3 (Finding A silent `#null`), §5.2/§5.8/§5.11/§5.12 (quirks #1–#19); `MONDIAN_FORK_DIFF.md` §6.1 (shadow `MAX` sentinel); spec 2.5, 2.8, 5.2.
    - *Benefit / cost:* Confirms that rejecting `ignoreInvalidMembers=true` and enforcing typed `CubeQueryError` codes (`E_*`, HTTP 400/403/409/503/504, never 500 on bad input) eliminates the entire silent-corruption and unhandled-500 bug class observed in eazyBI. The sole intentional silent fallback in the cockpit is `NO MATCH` / `E_AGG_STALE` → fact SQL (logged as `event: "cube.sql.route"`), which is strictly semantics-preserving.
    - *Verdict:* **ADOPT (confirmed across all phases, Section 5.2)** — with the narrow `42P01` single-retry fallback during agg swaps (item 18) as the only retry behavior.

---

### 9.2 Technology alternatives — verdicts

Binding evaluation of the full execution and interface options space. Every verdict is grounded in
the RE artifacts, spec Sections 1–8, and the constraints of 1.3 (`CLAUDE.md`).

| Option | What it means | Evidence | Verdict & binding rationale |
|---|---|---|---|
| **(A) In-memory JS engine (current)** | Existing columnar `CubeIndex` + `eval-cell.ts` + `postprocess.ts` in Node.js for `sample`, `csv`, and `api` sources. | Spec 1.2, 4.1, 4.2, 5.1.3; `definition-store.ts:45,102` (50 k row cap); `npm run golden:check`. | **CONFIRM (ADOPT — scoped to small sources ≤ 50 k rows).** Zero golden-master risk, sub-ms UX, and serves as the permanent parity oracle (3.4, 5.10). Never scale beyond 50 k rows in Node heap. |
| **(B) Postgres ROLAP via own SQL executor + pre-agg** | Pure TS `CubeQueryV2` → parameterized PG SQL compiler (`exec/sql/`) over `src/lib/db/pool.ts`, plus declarative `agg_*` tables + bitmask matching (5.3, 5.8). | Spec 1.3.1, 2.2–2.4, 2.9, 4.2, 5.3.7 (live PG 16 `isoyear`/`week` 58/58 verified); `MDX_TO_SQL_CAPTURE.md` §2, §6 (3 ms agg SQL). | **CONFIRM (ADOPT — primary path for large `pg` sources).** Reproduces the proven ROLAP+RAG architecture in-process with zero new containers (1.3.1), reuses `pg`/`DATABASE_URL`, and keeps one `cubeScope` security chain. |
| **(C) DuckDB in-process** | Embedded columnar DuckDB (`@duckdb/node-api` native addon) as a third `CubeExecutor` behind the 5.1 seam. | Spec 4.2, 7.2 (R2); `definition-store.ts:45`; `CLAUDE.md` (standalone Docker container, YAGNI 1.3.5). | **CONFIRM DEFERRED (R2 only; trigger tightened — see D8).** Rejected as primary path (native C++ packaging burden + second storage engine for data already in PG). Reopen R2 **only** if real CSVs exceed 50 k rows **and** PG staging (reusing Phase 1) is ruled out. |
| **(D) ClickHouse / dedicated OLAP DB** | Separate columnar OLAP database service alongside PostgreSQL. | Spec 1.3.1, 1.3.5, 2.9, 4.2; `MONDIAN_FORK_DIFF.md` §5.2 (`ClickHouseDialect.java` = optional external DWH dialect, not a requirement). | **CONFIRM REJECT.** Breaks one-container operational simplicity (1.3.1), adds ops/sync/auth surface (YAGNI 1.3.5); PG + `agg_*` covers the target 1 M–5 M+ row scale. Reopen only if Phase 2 `cube:bench` / prod hits PG ceilings even with pre-agg. |
| **(E) Mondrian / eazyBI as a running service or embedded engine** | Either (E1) run Private eazyBI as a backend service, or (E2) run/embed upstream Pentaho Mondrian (JVM/XMLA sidecar) instead of building `exec/sql/`. | Spec 1.3.1, 2.1, 2.5–2.9; `MONDIAN_FORK_DIFF.md` §2–§7; `MDX_TO_SQL_CAPTURE.md` §3, §5–§7; `CUBE_ENGINE_ARCHITECTURE.md` §1–§6; `CLAUDE.md` (mandate to replace eazyBI). | **REJECT (firm, both E1 & E2).** (1) Requires a separate JVM process/container, violating 1.3.1; (2) eazyBI is proprietary and our mandate is to replace it; (3) upstream Mondrian is a 3,700-class legacy Java/XML/MDX stack unmaintained as a service here (eazyBI had to patch `FormatterFactory` RCE and shadow-override `RolapAggregator`); (4) 2.9 proved the engine is a commodity SQL `GROUP BY` generator while the semantic wrapper is what we already own in `CubeQueryV2`; (5) running it inherits silent `#null`s (Finding A), broken negative `MAX` (shadow sentinel), silent `[]` (`level_members`), and unhandled 500s (`pages`, `drill_through`, `DupHierarchiesInTuple`), contradicting our loud-failure contract (2.8, 5.2). |
| **(F) Coding-query interface (raw SQL vs. CQL vs. fuller SQL vs. GraphQL vs. JSON-only)** | Text/coding query syntax exposed over UI, `/api/v1/*`, and MCP alongside `CubeQueryV2` JSON. | Spec 1.3.2, 1.3.6 (MDX frozen), 4.3, 5.6–5.7, 7.1 (R1); `MDX_TO_SQL_CAPTURE.md` §3, §5.1, Appendix A.2. | **CONFIRM WORKING HYPOTHESIS (CQL → `CubeQueryV2`, gated on mandatory R1 before Phase 3 ships).** Raw SQL pass-through is **REJECTED** (bypasses semantic layer, `cubeScope`, and `CUBE_LIMITS`, 5.9.1); free MDX is **REJECTED** (frozen 1.3.6, Finding A fragility); GraphQL is **REJECTED** (second stack, YAGNI); JSON `CubeQueryV2` stays the canonical stored/machine contract; CQL provides the provably safe coding projection pending R1's ≥ 20-prompt empirical validation (7.1). |
| **(G1) PostgreSQL `MATERIALIZED VIEW` for `agg_*` (within PG)** | Use `CREATE MATERIALIZED VIEW` + `REFRESH MATERIALIZED VIEW CONCURRENTLY` instead of managed `agg_*` tables. | `AggTableManager.java` / `MDX_TO_SQL_CAPTURE.md` §6.2 (`JdbcSchema` treats `TABLE`/`VIEW` equally); spec 5.8.2 (pre-swap total verification). | **REJECT `MATERIALIZED VIEW`; ADOPT versioned plain tables + atomic registry flip (D3).** `REFRESH CONCURRENTLY` cannot run the mandatory 5.8.2 pre-swap total check before exposing new data and requires a unique index over nullable grouping columns; versioned `agg_<cube>_<ver>` tables give both pre-swap verification and zero-lock cutover. |
| **(G2) PostgreSQL `GROUPING SETS` / rollup SQL for non-additive totals (within PG)** | Emit `GROUPING SETS` (or targeted secondary rollup SQL) in `exec/sql/` for totals/grand totals of non-additive measures (`distinctCount`, `avg`). | `AggregationManager.java:148` (`GroupingSetsList`); cockpit `src/lib/cube/postprocess.ts:14, 1267-1271, 1499-1504` (deduplicated union-mask totals). | **ADOPT (DESIGN, Phase 1 — see D6).** Under Grid Seam (D1a), per-row `distinctCount` cells cannot be summed in JS to produce a deduplicated total; `GROUPING SETS` (or a sibling total query) lets `exec/sql/` supply exact deduplicated total slices in `ExecutorGrid` so `shapeResult` maintains 100% parity with `postprocess.ts`. |

---

### 9.3 Decision log

Consolidated register of open owner decisions and decisions closed by this audit. Items that
conflict with a binding `CLAUDE.md` constraint, alter the Section 6 phase plan, or touch the golden
contract are explicitly marked **OWNER DECISION — pending**.

- **D1 — Shape of the executor seam (from 8.2):** **DECIDED ADOPT (a) GRID SEAM (2026-12-15, owner approved).** `ExecutorGrid` carries optional SQL rollup total slices for non-additive `distinctCount` totals so `shapeResult` stays the single shaping path with 100% parity against `postprocess.ts`.
- **D2 — Reject Mondrian / eazyBI as a running service or embedded engine (9.2 Option E):** **DECIDED REJECT.**
- **D11 [v2.0] — Adopt ClickHouse (Apache 2.0) as primary large-scale OLAP engine & eliminate Section 5.8 RAG (2026-12-15, owner approved):** **DECIDED ADOPT** ClickHouse (`clickhouse/clickhouse-server`, single container per white-label customer instance, pure-TS `@clickhouse/client` HTTP) behind the Grid Seam for large analytical datasets (50k → 1B+ rows). **SUPERSEDES** v1.4 Option B (Postgres ROLAP), Option D (ClickHouse rejection), and D3/D5/Section 5.8 (custom `agg_*` RAG pre-agg subsystem). PostgreSQL remains the app transactional DB; in-memory JS remains the ≤ 50k executor and golden parity oracle. DuckDB (+ DuckLake) remains an open-source pluggable option behind the same Grid Seam if a low-RAM tier is ever needed.
- **D3 — Phase 2 `agg_*` swap protocol (v1.4):** **SUPERSEDED by D11** (Section 5.8 eliminated).
- **D4 — DB-level read-only enforcement on the query path:** **DECIDED ADOPT** (adapted for ClickHouse in v2.0: `readonly = 1`, `max_execution_time`, `max_memory_usage` enforced per query).
- **D5 — Pre-agg security & freshness invariants (v1.4):** **SUPERSEDED by D11** (team scoping `cubeScope` + `source_refresh` watermark retained for ClickHouse sources).
- **D6 — Non-additive totals & out-of-grid formulas on `pg` (9.1 #8, 9.2 Option G2):** **DECIDED ADOPT** `GROUPING SETS` / sibling rollup SQL inside `exec/sql/` for `distinctCount`/`avg` totals in Phase 1; **DECIDED DEFER** `FastBatchingCellReader`-style secondary SQL batching for out-of-grid `tuple()`/`shift()`/`parent()` formulas (loud `E_NOT_SUPPORTED` on `pg` in Phase 1).
- **D7 — Add `validateOnly: true` to Phase 3 query endpoints & MCP (9.1 #9 — extension to 5.7):** **DECIDED ADOPT** optional `validateOnly: true` on `POST /api/v1/cubes/{cubeId}/query` and MCP `cube_query` (LOW risk, read-only, closes the `validate_calculated_member` gap without adding a new route).
- **D8 — Amend R2 (DuckDB) trigger criteria (9.2 Option C — refinement to 7.2):** **DECIDED CONFIRM DEFERRED** with tightened trigger: open R2 only if real CSV uploads exceed 50 k rows **and** Postgres `pg` staging (reusing Phase 1) is insufficient.
- **D9 — Gate all RE-inspired formula/UI/RAG extensions behind explicit triggers (9.1 #2, #4, #10, #12, #14, #20–#21, #24):** **DECIDED DEFER / REJECT** per 9.1 (strict YAGNI 1.3.5; zero impact on golden masters or Phases 0–3).
- **D10 — Optional decoupling of JSON `/api/v1/cubes*` + MCP from Phase 3 CQL (9.4):** **OWNER DECISION — pending (PROPOSED PHASE CHANGE if elected); recommendation: keep Section 6 order by default (ship `/api/v1/cubes*` + MCP with CQL in Phase 3), unless the owner needs API/MCP cube access before R1 completes.** Splitting JSON-only `/api/v1/cubes*` + MCP into an early Phase 1.5 would close the `CLAUDE.md` three-ways gap sooner with zero golden risk, but changes the Section 6 phase plan and therefore requires explicit owner approval.

---

### 9.4 Recommended extension sequence

Ordered by **unblocks first, lowest golden-regression risk first**, consistent with Section 6. Any
departure from Section 6 is explicitly flagged as a **PROPOSED PHASE CHANGE**.

1. **Gate 0 — Settle D1 (blocks Phase 0; zero code risk):** Owner confirms **D1 = (a) GRID SEAM** (8.2 / 9.3).
2. **Parallel research track — Execute R1 early (`docs/research/query-interface.md`, 7.1):** Run the ≥ 20-prompt FoodMart evaluation of CQL vs. raw SQL / fuller SQL / GraphQL / JSON-only / `pivot_table` JSON in parallel with Phase 0–1 so the Phase 3 coding-query verdict is settled before Phase 3 begins (consistent with Section 6; zero golden risk).
3. **Phase 0 — Harness, fixtures & Grid Seam (Section 6, lowest golden risk):** Extract `GridReader`/`shapeResult` (behavior-neutral, `npm run golden:check` byte-identical), add `exec/types.ts` + `exec/memory.ts` + `exec/route.ts`, load FoodMart + synth fixtures into `parity:check`, add `pg` source validation plumbing and `CUBE_SQL_TIMEOUT_MS`, and enforce the deterministic-`today` invariant (9.1 #5).
4. **Phase 1 — Postgres SQL executor + DB read-only + non-additive totals (Section 6):** Build `exec/sql/` (`plan`/`compile`/`render`/`execute`/`drillthrough`), `LATERAL` event fact view, verified PG 16 time levels (`isoyear`/`week`, 5.3.7), `cubeScope` `WHERE`, pre-flight limits, `BEGIN READ ONLY` + `SET LOCAL statement_timeout` (D4), `GROUPING SETS` / rollup slices for `distinctCount`/`avg` totals (D6), `E_*` error taxonomy, structured `cube.sql.*` logs + admin plan telemetry (9.1 #7), and `cube-bench.ts`. In-memory path remains untouched; `parity:check` proves full scope and numeric parity.
   - *Optional **PROPOSED PHASE CHANGE (needs owner approval — see D10):*** If API/MCP consumers need cube queries before Phase 2/R1 finishes, insert **Phase 1.5** shipping `src/lib/api/cubes.ts` + JSON-only `/api/v1/cubes*` + MCP `cube_query`/`cube_metadata` (reusing Phase 1 directly, zero golden risk), then layer CQL + editor Query panel in Phase 3. Otherwise keep Section 6's unified Phase 3.
5. **Phase 2 — Pre-aggregation (RAG) + R3 sizing (Section 6 + D3/D5):** Implement `agg` declarations + `cube_agg_registry`, builder with versioned table swap + pre-swap total check + atomic registry pointer flip + single `42P01` fallback (D3), `teams` scope bit + `timeFilter` day-level bit + stable `source_refresh` stamp + zero-size/compression warnings (D5), `CUBE_AGG_TOKEN` + `POST /api/cubes/agg/build`, and deliver the R3 sizing report (7.3).
6. **Phase 3 — CQL facade + three-ways `/api/v1/cubes*` & MCP + `validateOnly` (Section 6 + D7):** After R1 is accepted, ship the ~200-line CQL parser/compiler (5.6), shared `src/lib/api/cubes.ts`, `/api/v1/cubes*` + OpenAPI/Swagger UI, MCP `cube_query`/`cube_metadata` with `validateOnly: true` (D7), and the English editor Query panel (5.7.3).
7. **Post-Phase 3 triggered backlog (only when trigger fires — YAGNI 1.3.5, zero pre-building):**
   - *T1 (first `pg` dimension > 300 members):* Scoped server-side member search (`search_members` analogue, 9.1 #10) over UI + `/api/v1/*` + MCP.
   - *T2 (report-author demand, pure `shapeResult`/`expr.ts`, lowest risk):* `top_percent`/`top_sum` & `filter.others` (9.1 #12), pure-numeric `periodDays()`/`periodWorkdays()` & `prevRow()` (9.1 #14), `bytes`/`durationSeconds` presets & pure-SVG sparklines (9.1 #4).
   - *T3 (R3 / production `pg` bottlenecks):* Multiple `agg_*` tables per cube + smallest-agg selector (9.1 #20), exact-grain `GROUP BY` elision (9.1 #21), stamp-and-scope-keyed SQL result cache (9.1 #24), or batched secondary SQL lookups for out-of-grid `tuple()`/`shift()`/`parent()` (9.1 #8).
   - *T4 (CSV > 50 k rows AND PG staging ruled out):* Execute R2 (`docs/research/duckdb-csv.md`, D8 / 7.2).
   - *T5 (cross-cube KPI unsolvable by PG `VIEW` or paired widgets):* Design scoped lookup-cube support (9.1 #2).

---

## Changelog
- 2026-12-15 — v2.0: Owner-approved architecture upgrade — **D1 = (a) GRID SEAM** closed; **D11** adopts **ClickHouse (Apache 2.0)** as the primary large-scale OLAP engine for single-tenant white-label customer servers (lifting the single-DB constraint from v1.4); Section 5.8 (Mondrian RAG pre-aggregation) eliminated; Section 6 re-phased (Phase 0 Grid Seam → Phase 1 ClickHouse Executor → Phase 2 Connector-Agnostic Ingestion & Large CSV → Phase 3 CQL + Three Ways).
- 2026-12-15 — v1.4: Technology & improvement audit — Section 9 (improvement potential from the
  RE; technology alternatives A–G decided, incl. Mondrian/eazyBI-as-service rejection; decision
  log D1–D10; recommended extension sequence); added 9.2 pointer in 4.2.
- 2026-12-15 — v1.3: Section 8 (independent review) completed; the four residual contradictions
  (3.2 ordering, 5.3.3 `ORDER BY` + P1-invariant text, 5.3.8 empty-set note) corrected to match
  the `[v1.2]` findings; D1 (executor seam) recorded as pending owner decision;
  distinctCount empty-string→NULL normalization rule added (8.1 E2, 5.3.8) —
  verified at `fact-index.ts:767-769`.
- 2026-12-15 — v1.2: independent review — E1 (P1 page-level `GROUP BY` artifact), E2 (empty-set
  `null` semantics), E4 (canonical member order, not `ORDER BY` key); inline corrections marked
  `[v1.2]`.
- 2026-12-15 — v1.1: 5.3.7 time-level SQL verified live against PostgreSQL 16 — `IsoJahr` =
  `extract(isoyear …)`, `IsoWoche` = `extract(week …)` (PG has no `isoweek` unit; the
  `date_trunc('week', …)` year shortcut is wrong at ISO boundaries); 58/58 boundary dates
  match the cockpit `isoWeekParts` oracle; boundary dates pinned as mandatory parity vectors.
- 2026-12-15 — v1.0: initial spec approved as working basis (extend-vs-new = executor seam;
  both execution paths; CQL pending R1; pre-agg per captured RAG semantics with loud
  validation; shadow-aggregator semantics explicitly not replicated).

---

## Appendix A — Critical captured evidence (inlined so this spec stands alone)

### A.1 Core pivot capture (the S2 reference, complete)
MDX fired:
```
SELECT {[Measures].[Store Sales], [Measures].[Unit Sales]} ON COLUMNS,
       {[Products].[Product Family].Members} ON ROWS
FROM [Sales] WHERE [Time].[Year].[1997]
```
Engine unparse (canonicalized): `where [Time].[1997]` (resolves to the real 1997 member).
Generated SQL, in order:
```sql
-- 1) enumerate row-axis members (S1)
select "product_class"."product_family" as "c0"
from "product" as "product", "product_class" as "product_class"
where "product"."product_class_id" = "product_class"."product_class_id"
group by "product_class"."product_family"
order by CASE WHEN "product_class"."product_family" IS NULL THEN 1 ELSE 0 END,
         "product_class"."product_family" ASC
-- -> 5 rows (Bakery, Dairy, Grocery, Meat, Produce)

-- 2) optimizer cardinality probes
select count(distinct "product_family") from "product_class"
select count(distinct "the_year") from "time_by_day"

-- 3) THE FACT AGGREGATION (Segment.load)
select "product_class"."product_family" as "c0",
       "time_by_day"."the_year"         as "c1",
       sum("sales_fact_1997"."unit_sales")  as "m0",
       sum("sales_fact_1997"."store_sales") as "m1"
from   "sales_fact_1997" as "sales_fact_1997",
       "product"         as "product",
       "product_class"   as "product_class",
       "time_by_day"     as "time_by_day"
where  "sales_fact_1997"."product_id"  = "product"."product_id"
  and  "product"."product_class_id"    = "product_class"."product_class_id"
  and  "sales_fact_1997"."time_id"     = "time_by_day"."time_id"
  and  "time_by_day"."the_year"        = 1997
group by "product_class"."product_family", "time_by_day"."the_year"
```
Result: 5 rows × 2 measures; Bakery = 109,564.07 store sales / 12,328 unit sales (G2/G3).

### A.2 eazyBI's native `pivot_table` request (what the real UI sends)
```json
[{"type":"pivot_table",
  "columns":{"dimensions":[{"name":"Measures","include":["[Measures].[Store Sales]"]}]},
  "rows":{"dimensions":[{"name":"Products","include":
    ["[Products].[Product Family].[Bakery]","[Products].[Product Family].[Dairy]","[Products].[Product Family].[Meat]"]}]},
  "page":["[Time].[Year].[1997]"]}]
```
rewritten by the Ruby layer to:
```
with set VisibleColumns as '{[Measures].[Store Sales]}'
  set VisibleRows as 'Hierarchize({[Products].[Bakery], [Products].[Dairy], [Products].[Meat]})'
select [VisibleColumns] ON COLUMNS, [VisibleRows] ON ROWS
from [Sales] where [Time].[1997]
```
Axis modifiers captured live (all 200 OK): `order` → `Order(…, [measure], DESC)`; `extreme`
(top_count/top_percent/top_sum + bottom) → `Selected*/Reduced*/Others*` set machinery with a
calculated `$all_others` member (caption "All others" — the eazyBI ancestor of the cockpit's
`"All others"` row); `filter` → `Filter(Hierarchize(…), (expr > value))` with AND-combined
conditions; `nonempty_crossjoin` → `Generate(NonEmptyCrossJoin(…, DefaultMember), …)`.
**Design note:** the cockpit already has all of these as *typed fields* in `CubeQueryV2`
(`sort`, `top`+`others`, `rowFilters`, nonempty default) — the semantic layer eazyBI builds
with MDX set-function strings is the cockpit's data model. That is the "wrapper, not engine"
finding (2.9) in concrete form.

### A.3 RAG MATCH / NO MATCH (complete, from the live slices)
MATCH (agg table active, the A.1 request):
```
[mondrian.rolap.agg.AggregationManager] MATCH: sales_fact_1997
   foreign=0x0000000000000000000000000000000000000000000000000000000000001001
   measure=0x000000000000000000000000000000000000000000000000010000000000000
   aggstar=0x0000000000000000000000000000000000000000000000000111000001111111
   AggStar=agg_sales_rag
   [Store Cost] (14): sum("agg_sales_rag"."store_cost")
   [Unit Sales] (12): sum("agg_sales_rag"."unit_sales")
   [Store Sales] (13): sum("agg_sales_rag"."store_sales")
   Product Family (0): "agg_sales_rag"."product_family"
   Brand Name (1): "agg_sales_rag"."brand_name"
   Product Name (2): "agg_sales_rag"."product_name"
   Year (3): "agg_sales_rag"."the_year"
   Quarter (4): "agg_sales_rag"."quarter"
   Month (5): "agg_sales_rag"."month_of_year"
   Day (6): "agg_sales_rag"."day_of_month"
generateSqlQuery: sql=select "agg_sales_rag"."product_family" as "c0",
  "agg_sales_rag"."the_year" as "c1",
  sum("agg_sales_rag"."store_sales") as "m0"
  from "agg_sales_rag" as "agg_sales_rag"
  where "agg_sales_rag"."the_year" = 1997
  group by "agg_sales_rag"."product_family", "agg_sales_rag"."the_year"
-- 5 rows, exec+fetch 3 ms, total 24 ms — no joins
```
NO MATCH (same request + Customers on rows):
```
[mondrian.rolap.agg.AggregationManager] NO MATCH : sales_fact_1997
   Agg Stars=[ agg_sales_rag ]        <- known but unusable (Customers uncovered)
-- fact SQL runs instead (S2 shape with the customer join), correct 553,390.66
```
The agg table itself (2.4.2): 7,373 rows, `sum(store_sales) = 553,390.66` = fact total.
Enablement: `"mondrian.rolap.aggregates.Use" = true` under `[mondrian]` in `eazybi.toml`
(applied via `System.setProperty`); the default `false` is upstream behavior (2.4.7).

### A.4 Drill-through (complete, the S5 reference)
```sql
select "product_class"."product_family" as "Product Family",
       "product"."brand_name"           as "Brand Name",
       "product"."product_name"         as "Product Name",
       "time_by_day"."the_year"         as "Year",
       "time_by_day"."quarter"          as "Quarter",
       "time_by_day"."month_of_year"    as "Month",
       "time_by_day"."day_of_month"     as "Day",
       "time_by_day"."week_of_year"     as "Week",
       "customer"."country"             as "Country",
       "customer"."state_province"      as "State Province",
       "customer"."city"                as "City",
       "customer"."fullname"            as "Name",
       "sales_fact_1997"."store_sales"  as "Store Sales"
from "sales_fact_1997" as "sales_fact_1997"
  left outer join "customer" as "customer"
    on ("sales_fact_1997"."customer_id" = "customer"."customer_id"),
  "product" as "product", "product_class" as "product_class",
  "time_by_day" as "time_by_day"
where "sales_fact_1997"."product_id"   = "product"."product_id"
  and "product"."product_class_id"     = "product_class"."product_class_id"
  and "product_class"."product_family" = 'Bakery'      -- cell context from `row`
  and "sales_fact_1997"."time_id"      = "time_by_day"."time_id"
  and "time_by_day"."the_year"         = 1997          -- cell context from `page`
order by "product_class"."product_family" ASC, "product"."brand_name" ASC, …
```
Semantics: no GROUP BY/SUM; `max_rows` capped; explicit `return` restricts the select list
(level-key columns get a `(Key)` alias suffix); empty `return` = the cube's
`drill_through_return` annotation + the column measure; two-stage execution (trivial pivot
resolves the cell first).

### A.5 Drill-across (placeholder mode, as the real UI sends it)
```json
{"type":"pivot_table",
 "columns":{"dimensions":[
   {"name":"Measures","include":["[Measures].[Store Sales]"]},
   {"name":"Customers","include":["[Customers].[State Province].[CA]","[Customers].[State Province].[WA]"],
    "drilled_into_from":["[Products].[Product Family].[Bakery]"],"preserve_order":true}]},
 "rows":{"dimensions":[{"name":"Products","include":["[Products].[Product Family].[Bakery]"]}]},
 "page":["[Time].[Year].[1997]"]}
```
→
```
with member [Customers].[$hidden_all_member] as '[Customers].DefaultMember', $caption = ""
set VisibleColumns as 'Crossjoin({[Measures].[Store Sales]}, {[Customers].[$hidden_all_member]})'
set VisibleRows as 'Hierarchize({[Products].[Bakery]})'
select [VisibleColumns] ON COLUMNS, [VisibleRows] ON ROWS from [Sales] where [Time].[1997]
```
The drilled dimension is skipped from its own axis; its contribution (the drill breadcrumb,
empty caption) arrives through the Measures dimension's CrossJoin on the same axis. Breakdown
mode: when the measure itself is in `drilled_into_from`, the target dimension's whole include
set is emitted (± `Hierarchize`, ± `Except`). The cockpit's native drill operations (2.8 #18)
make this string machinery unnecessary.

---

## Appendix B — eazyBI runtime property set (verbatim) and enablement path

`eazybi/config/initializers/mondrian.rb` hardcodes, per key, `System.setProperty`:
`mondrian.rolap.ignoreInvalidMembers=true`, `mondrian.rolap.ignoreInvalidMembersDuringQuery=true`,
`mondrian.olap.elements.NeedDimensionPrefix=true`, `mondrian.rolap.queryTimeout=60` (deployment
toml: `queryTimeout=300`), `result.limit=0`, `rolap.maxQueryThreads=10`,
`rolap.maxSqlThreads=30|100`, `rolap.agg.SegmentCacheManager.actorThreads=1|10`,
`rolap.cellBatchSize=100000`, `rolap.native.ExpandNonNative=true`,
`rolap.evaluate.MaxEvalDepth=20`, `rolap.EnableInMemoryRollup=false`,
`rolap.compareSiblingsByOrderKey=true`, `rolap.hierarchizeMaxLevelMembers=100000`,
`jdbcDrivers=""`, `util.memoryMonitor.enable=true`, `olap.fun.skipJavaFunDefs="Now,Date"`,
`olap.cellFormatter.allowedClasses="com.eazybi.mondrian.formatter.*"`,
`olap.cellFormatter.scriptEnabled=false`. **Absent by design:** `aggregates.Use` /
`aggregates.Read` (upstream default `false` — 2.4.7). Precedence: env var > toml > built-in
overrides. Adopt/reject mapping: Section 2.5.

## Appendix C — Shadow `RolapAggregator` and the UDF catalogue

### C.1 Shadow aggregator (live semantics, 2.6)
| Aspect | Base `a02b30b0fe` | Core fork jar | Extensions jar (LIVE) |
|---|---|---|---|
| MAX sentinel | `Double.NEGATIVE_INFINITY` | `Double.NEGATIVE_INFINITY` ✓ | **`Double.MIN_VALUE`** |
| CountDistinct SQL | `count(distinct X)` | `count(distinct X)` ✓ | **`nullif(coalesce(count(distinct X),0),0)`** |
| Ctor visibility | `protected` | `protected` ✓ | **`public`** |
| Extra nested aggs | — | — | `AvgFromAvg`, `AvgFromSum`, `SumFromAvg`, `BaseAggor` |
Winner proof: live distinct-count probe SQL contained the shadow wrapper (2.6); both temporary
changes reverted; final reference query still 553,390.66. Evidence:
`eazybi_reverse\setup\slice_shadowprobe.log`.

### C.2 UDF catalogue (116 decompiled classes, ~78 function names)
Date/period: `AnyDateInPeriod, CurrentDateMember, CurrentHierarchyMember, Date, DateAddDays,
DateAddWorkdays, DateAfterPeriodEnd, DateBeforePeriodEnd, DateBetween, DateCompare,
DateDiffDays, DateDiffHours, DateDiffMinutes, DateDiffWorkdays, DateDiffWorkHours,
DateInPeriod, DateMembersBetween, DateMember, DateParse, DateToTimestamp, DateWithoutTime,
FuturePeriods, MiddleDate, NextStartDate, PreviousPeriods, StartDate, TimestampToDate`.
Member/level: `CachedMember, ChildrenSet, DescendantsSet, DefaultContext, CurrentHierarchy,
CurrentTuple, CurrentUserName, CurrentUser, CurrentUserEmail, GetCaption,
GetCaptionWithoutKey, Key, getMemberByKey, getMemberNameByKey, getMemberNamesByKeys,
getMembersByKeys, getParentMemberNameByKey, getLinkedMember, getLinkedMemberName(s),
getLinkedMembers, NonEmptyString, NonZero`. Set/calc: `CalculatedChildrenSet,
CascadingChildrenSet, CumulativeSum, NamedSet, PreviousRowValue, PreviousValue,
SearchHierarchyMembers, SearchLevelMembers, AllProperties, ConstantColumnValue,
ConstantValue, ExtractString, StringInCSV, IsNumber, Titleize`. Annotation: `getAnnotation,
getProperty, getDate, getNumber, getString, getBoolean, get`. Utility: `CatchException,
Profiling, Sleep, Now, SparklineData, StoredMeasures`. Registered into every account schema
via `include_schema(udf_shared_schema)` (109 names, dynamic class-name construction).
**Cockpit stance:** reference only. The equivalents that matter already exist as typed query
fields or `expr.ts` functions; the rest is scope creep (1.3.5).

## Appendix D — Evidence file index (human reference)
- Live MDX→SQL captures, quirks 1–19, UDF catalogue, status: `eazybi_reverse\MDX_TO_SQL_CAPTURE.md`
  (the source of Sections 2–3 and Appendices A–C).
- Fork structure, base pinning (`a02b30b0fe`, `9.0.0.0-TESTNONE-208`), property set, modified-core
  verdicts, shadow aggregator: `eazybi_reverse\MONDIAN_FORK_DIFF.md`.
- Raw slices: `eazybi_reverse\setup\slice_*.log` (pivot1, drill1/2, rag1..5, pv_*, drilled*,
  dimlevel2, shadowprobe, clean1), request bodies `setup\body\*.json`, responses
  `setup\resp_*.json`, MDX fixtures `setup\mdx\m1..m6.mdx`, capture scripts
  `setup\capfile.ps1` / `capquery.ps1`, agg DDL script `setup\mkrag.ps1`.
- Decompiled fork: `eazybi_reverse\decompiled\mondrian\…` (core),
  `eazybi_reverse\decompiled\extensions\…` (UDFs, formatters, shadow `RolapAggregator.java`).
- Fork diff data: `eazybi_reverse\forkdiff\score_base.tsv` (763-row Jaccard ranking),
  `eazybi_reverse\forkdiff\udf_catalog.csv`.
- Pinned upstream base worktree: `eazybi_reverse\upstream\base-a02b30b0fe`.
- Cockpit concept doc (German, "one engine, one chain" — the design this spec extends):
  `nc-analytics-cockpit\docs\cube-engine-konzept.md`; data model:
  `nc-analytics-cockpit\docs\datenmodell.md`.










