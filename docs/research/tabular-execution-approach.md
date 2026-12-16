# Research Note — Execution Approach for Large Tabular Fact Data (Pre-Aggregation Necessity Check)

**Date:** 2026-12-15  
**Status:** Research input only — **no changes applied to `docs/cube-engine-spec.md` (v1.4) or source code.** Spec modifications require explicit owner approval.  
**Related documents:** [cube-engine-spec.md](../cube-engine-spec.md) (v1.4, incl. Section 9 audit & Decision Log D1–D10), [research-olap-alternatives.md](../research-olap-alternatives.md) (2026-12-15).

---

## Executive Summary

Because the cockpit's data model is **tabular** (one flat fact table per source, dimensions as columns of that table, **no star-schema joins**), the full Mondrian-style RAG pre-aggregation subsystem in spec Section 5.8 is **not needed up front** for 1M–10M row sources — **provided** PostgreSQL receives basic planner hygiene (`CREATE STATISTICS` on derived time expressions + modest `work_mem`/parallelism settings).

Three empirical findings from local PostgreSQL 16.16 benchmarks (1M, 10M, and 100M synthetic support-ticket rows) drive this conclusion:

1. **Plain PostgreSQL 16 hits a planner trap on derived time columns — and fixing it removes the immediate need for pre-agg up to 10M rows (MEASURED).** At 10M rows, `GROUP BY extract(isoyear ...), team, product` took **5,456 ms** with stock PG defaults because the planner had no statistics on the derived expression, misestimated 10,000 groups as 10M, and spilled a 366 MB external sort to disk — even though the parallel table scan took only **541 ms**. Adding a single `CREATE STATISTICS` object dropped execution time to **1,048 ms** (stock `work_mem=4MB`, 2 workers) and **653 ms** (`work_mem=64MB`, 4 workers) — well inside the `< 2 s` interactive target.
2. **Plain PostgreSQL DOES hit a hard scan-rate wall before 100M rows, and a `count(distinct)` wall at 10M rows (MEASURED).** At 100M rows (8.05 GB), even with expression statistics and `work_mem=64MB` / 4 parallel workers, a full-table additive query takes **5,501 ms** and a 30%-filtered query takes **2,877 ms**. Meanwhile, `count(distinct dtext)` cannot use parallel partial aggregation in PG 16 and spills to disk: **1,101 ms** at 1M, **11,392 ms** at 10M stock (**7,686 ms** tuned), and **24,932 ms** at 10M when combined with `GROUPING SETS` (D6).
3. **D3 versioned plain tables decisively beat PostgreSQL `MATERIALIZED VIEW`s (MEASURED), while Report-Level Result Caching (Option E) closes the `distinctCount` gap that pre-agg cannot cover.** At 10M rows (day × team × product = 2.19M agg rows), rebuilding a D3 versioned table (`CREATE TABLE AS`) + mandatory pre-swap total check + `0.09 ms` registry flip took **5,296 ms** total with zero read locks — **4.9× faster** than `REFRESH MATERIALIZED VIEW CONCURRENTLY` (**25,872 ms**). At 100M rows, a 72k-row month-grain D3 rollup built in **33.1 s** and served queries in **22.9 ms** (**400×** faster than stock+stats PG).

**Proposal for owner:** Keep Phase 1 (SQL executor, **Option A**) + add mandatory PG expression statistics / tuning + add a lightweight **Option E** (stamp- and scope-keyed report result cache, ~100 LOC, which uniquely accelerates dashboards and `distinctCount`/D6). **PROPOSED PHASE CHANGE:** Convert Phase 2 (Section 5.8 pre-agg) from a mandatory upfront phase into a **trigger-gated, slimmed tabular D3 rollup phase** (activated only when a real `pg` source crosses ~10M rows or misses `< 2 s` in `cube:bench`).

---

## 1. Question, Context, and Planning Assumptions

### 1.1 Context (self-contained)

The cockpit (`netcup-analytics-cockpit`) is a single Next.js 15 / TypeScript application deployed as **one Docker container** (`node:22-alpine`, `Dockerfile`), with PostgreSQL (`pg` driver via `DATABASE_URL`) as its relational store and no separate backend service (binding constraint, `CLAUDE.md` / spec 1.3.1).

- **Existing OLAP engine (`src/lib/cube/*`):** A complete logical cube model (`CubeQuery` v2: up to 4 axis dims / 8 total placed dims, `rows`/`columns`/`pages`, `sum`/`avg`/`min`/`max`/`distinctCount` + post-aggregation calculated measures, UTC time hierarchies including `IsoJahr`/`IsoWoche`, drill, Top-N with `"All others"`, totals, team scoping via `cubeScope`, hard DoS caps in `CUBE_LIMITS` such as `maxRows = 1,000` and `maxCells = 40,000`). Small `sample`/`csv`/`api` sources (capped at 50,000 rows in `src/lib/cube/definition-store.ts:45,102`) execute synchronously over an in-memory columnar `CubeIndex` (`Int32Array` + `Float64Array` + CSR inverted indexes, ~6 MB at 50k rows, `src/lib/cube/fact-index.ts:13`), guarded by byte-identical golden masters (`npm run golden:check`).
- **Tabular fact model:** Unlike Private eazyBI / Pentaho Mondrian (which runs ROLAP over a multi-table star schema with 3–5 dimension joins per `Segment.load`), every cockpit source is a **flat single table** — dimensions and measures are columns of the same table (with optional `LATERAL` unpivoting for multi-date-column cubes, spec 5.3.2). There are **no star-schema joins**.
- **Spec v1.4 baseline:** Spec Section 4.2 & 9.2 confirmed **Option B** (Postgres ROLAP SQL executor + pre-agg) and rejected ClickHouse; Section 5.8 specifies an eazyBI-RAG-style pre-aggregation subsystem (the largest subsystem in the spec); Decision Log **D3** adopted versioned plain tables (`agg_<cube>_<ver>`) + pre-swap total verification + atomic registry flip (rejecting `MATERIALIZED VIEW`), and **D6** adopted `GROUPING SETS` / rollup SQL in Phase 1 for non-additive `distinctCount`/`avg` totals.

### 1.2 Research Question

For a **tabular** fact model (flat table, dimensions as columns, no joins) in PostgreSQL served by a single Node.js app:

1. Is plain single-table `GROUP BY` in PostgreSQL fast enough, and up to what row count? *(Measured below.)*
2. Beyond that point, which acceleration mechanism is the simplest that still satisfies all constraints — and is it cheaper than building the full spec Section 5.8 RAG subsystem?
3. Does any approach make Section 5.8 obsolete, partially obsolete, or unnecessary at realistic scale?

### 1.3 Planning Assumptions (explicitly ASSUMED)

All workload parameters below are **ASSUMED** planning inputs (not observed production telemetry yet):

| Parameter | Assumed Value | Status |
|---|---|---|
| Largest source scale | **1M**, **10M**, and **100M** rows (a support-ticket event table spanning ~3 years) | **ASSUMED** |
| Grouping shape | Single-table `GROUP BY` over 1–4 grouping columns, including derived time expressions (`extract(isoyear from ...)`, UTC day/month truncation), `team` (~10 values), `product` (~200 values) | **ASSUMED** |
| Aggregate shape | 1–5 aggregates per query: `sum`, `count`, `avg`, plus the expensive case `count(distinct dtext)` (~50,000 distinct values) | **ASSUMED** |
| Filter selectivity | `WHERE` predicates at **10–100%** selectivity (notably ~30% `team IN (...)` mirroring `cubeScope`, and ~8–33% `ts` range mirroring `timeFilter`) | **ASSUMED** |
| Interactive latency target | **< 2,000 ms (2 s)** median query execution for interactive exploration; spec hard timeout remains `CUBE_SQL_TIMEOUT_MS = 30,000 ms` | **ASSUMED** |
| Concurrency | Small internal user base (team leads + occasional API/MCP agents; low single-digit concurrent queries) | **ASSUMED** |
| Data refresh cadence | Periodic batch / daily or hourly sync into Postgres (not sub-second streaming OLTP) | **ASSUMED** |

---

## 2. Benchmarks (PostgreSQL 16.16 — MEASURED)

### 2.1 Environment & Dataset

All measurements ran against the local Docker container `eazybi-pg` (DB `foodmart`, throwaway schema `bench_tmp`, zero existing tables touched).

- **Engine:** `PostgreSQL 16.16 (Debian 16.16-1.pgdg13+1) on x86_64-pc-linux-gnu, 64-bit` (`postgres:16` image).
- **Host / container resources:** 24 vCPUs visible (`nproc = 24`), 15 GiB RAM (14 GiB available for OS page cache), 945 GiB free SSD/WSL2 storage.
- **Stock PostgreSQL configuration (baseline for all "Stock" runs):** `shared_buffers = 128 MB`, `work_mem = 4 MB`, `maintenance_work_mem = 64 MB`, `effective_cache_size = 4 GB`, `max_parallel_workers = 8`, `max_parallel_workers_per_gather = 2`, `jit = on`, `random_page_cost = 4`.
- **Tuned session override (labeled "Tuned"):** `SET work_mem = '64MB'; SET max_parallel_workers_per_gather = 4;` (two standard config lines; no extensions).
- **Synthetic tables (`bench_tmp.f1m`, `f10m`, `f100m`):** 6 columns (`ts timestamptz` monotonically spread over 3 years `2023-01-01..2025-12-31` with ±1 day jitter, `team text` [10 distinct], `product text` [200 distinct, independent of `team`], `other text` [500,000 distinct], `amount numeric(10,2)`, `dtext text` [50,000 distinct, prime-hashed uniformly]). Sizes after `VACUUM ANALYZE`:
  - `f1m`: **1,000,000 rows** — **80 MB** (built in 0.78 s)
  - `f10m`: **10,000,000 rows** — **805 MB** (built in 7.13 s)
  - `f100m`: **100,000,000 rows** — **8,045 MB / 8.05 GB** (built in 86.76 s; fits inside the 14 GiB OS page cache — note that on a memory-constrained server where 8 GB exceeds RAM, disk I/O would make raw 100M scans even slower than measured here).
- **Measurement discipline:** Every query ran **3 times** inside a server-side wrapper that references every aggregate output column (preventing planner target-list pruning while avoiding client stdout transfer overhead for 2M-row intermediate tests); **median** of 3 runs is reported below, supplemented by `EXPLAIN (ANALYZE, BUFFERS)` for key plans. Exact SQL is in **Appendix A**.

### 2.2 Table 1 — Single-Table Query Latency (Median of 3 Runs, ms)

All numbers below are **MEASURED** unless explicitly labeled **EXTRAPOLATED**. Bold cells breach the **ASSUMED < 2,000 ms** interactive target.

| Query ID & Shape | Output Groups (1M / 10M / 100M) | Config Variant | 1M rows (80 MB) | 10M rows (805 MB) | 100M rows (8.05 GB) |
|---|---|---|---:|---:|---:|
| **Q1** `GROUP BY day, team, product` (`sum, count, avg`) — high-cardinality grain | 1.00M / 2.19M / 2.19M | Stock PG 16 | 660 ms | **13,008 ms** | *(not run — >60 s, see tuned)* |
| **Q1** `GROUP BY day, team, product` (`sum, count, avg`) | 1.00M / 2.19M / 2.19M | Tuned (`64MB`, 4w) + expr stats | — | **4,698 ms** | **15,275 ms** |
| **Q1b** `GROUP BY isoyear, team, product` (`sum, count, avg`) — typical UI grid (`<= maxCells`) | 8.6k / 10k / 10k | Stock PG 16 (no expr stats) | 308 ms | **5,456 ms** | *(EXTRAPOLATED: ~55–65 s)* |
| **Q1b** `GROUP BY isoyear, team, product` (`sum, count, avg`) | 8.6k / 10k / 10k | Stock PG 16 + `CREATE STATISTICS` | — | 1,048 ms | **9,163 ms** |
| **Q1b** `GROUP BY isoyear, team, product` (`sum, count, avg`) | 8.6k / 10k / 10k | Tuned (`64MB`, 4w) + `CREATE STATISTICS` | — | 653 ms | **5,501 ms** |
| **Q2a** Q1 + 30% `WHERE team IN (...)` (`cubeScope` filter) | 300k / 658k / 658k | Stock PG 16 | 272 ms | 1,935 ms | *(EXTRAPOLATED: ~19–25 s)* |
| **Q2b** Q1b + 30% `WHERE team IN (...)` (`cubeScope` filter) | 2.6k / 3.0k / 3.0k | Stock PG 16 (no expr stats) | 159 ms | 1,507 ms | **16,626 ms** |
| **Q2b** Q1b + 30% `WHERE team IN (...)` | 2.6k / 3.0k / 3.0k | Stock PG 16 + `CREATE STATISTICS` | — | — | **4,750 ms** |
| **Q2b** Q1b + 30% `WHERE team IN (...)` | 2.6k / 3.0k / 3.0k | Tuned (`64MB`, 4w) + `CREATE STATISTICS` | — | 324 ms | **2,877 ms** |
| **Q2c** Q1b + ~33% `WHERE ts` (1-year `timeFilter`) | 3.9k / 4.0k / 4.0k | Stock PG 16 (no expr stats) | 124 ms | 1,120 ms | **18,892 ms** |
| **Q2c** Q1b + ~33% `WHERE ts` (1-year `timeFilter`) | 3.9k / 4.0k / 4.0k | Stock PG 16 + `CREATE STATISTICS` | — | — | **3,547 ms** |
| **Q2c** Q1b + ~33% `WHERE ts` (1-year `timeFilter`) | 3.9k / 4.0k / 4.0k | Stock PG 16 + stats + **BRIN(`ts`)** | — | 392 ms | **3,223 ms** |
| **Q2d** Q1b + ~8% `WHERE ts` (1-quarter `timeFilter`) | — / 2.0k / 2.0k | Stock PG 16 + stats + **BRIN(`ts`)** | — | 111 ms | 869 ms |
| **Q3a** Q1b + `count(distinct dtext)` (50k distinct) | 8.6k / 10k / 10k | Stock PG 16 | 1,101 ms | **11,392 ms** | *(EXTRAPOLATED: ~130–160 s)* |
| **Q3a** Q1b + `count(distinct dtext)` | 8.6k / 10k / 10k | Tuned (`64MB`, 4w) | — | **7,686 ms** | *(EXTRAPOLATED: ~90–115 s)* |
| **Q3b** Q1 (`day+team+prod`) + `count(distinct dtext)` | 1.00M / 2.19M / 2.19M | Stock PG 16 | 1,596 ms | **16,123 ms** | *(EXTRAPOLATED: ~180–220 s)* |
| **Q3c** Q3a + `GROUPING SETS ((1,2,3),(1,2),())` (**D6 totals**) | 8.7k / 10.1k / 10.1k | Stock PG 16 | **2,789 ms** | **24,932 ms** | *(EXTRAPOLATED: >280 s, timeout)* |
| **Pre-agg hit (day grain, 2.19M rows)** Q1b over `agg_v2` | 10k | Stock PG 16 | — | 253 ms | *(same table size: ~253 ms)* |
| **Pre-agg hit (month grain, 72k rows)** Q1b (`year+team+prod`) over `agg_month_v2` / `agg_month_100m` | 6k | Stock PG 16 | — | 21.3 ms | 22.9 ms |
| **Pre-agg hit (month grain, 72k rows)** Q2b (`+30% team`) over `agg_month_v2` | 1.8k | Stock PG 16 | — | 10.9 ms | *(same table size: ~11 ms)* |

*Extrapolation note:* 100M figures for `Q1b` (no stats) and `Q3a/b/c` were not executed 3× because each single external-merge sort over 100M rows spills >4–5 GB of temp files and exceeds 60–280 s; extrapolations apply the measured 10× linear scan scaling plus the measured `O(N log N)` sort factor observed between 1M and 10M (e.g. `Q3a`: 1,101 ms → 11,392 ms = 10.35×; `Q3c`: 2,789 ms → 24,932 ms = 8.94×). Note also that `agg_month_v2` uses calendar `year` (`extract(year from month_start)`, 6,000 groups) because ISO year (`IsoJahr`) cannot be rolled up from calendar months — only from day or ISO-week grain (spec 5.3.7).

### 2.3 Table 2 — Pre-Agg Refresh / Rebuild Cost (10M & 100M, Stock PG 16 Defaults, MEASURED)

Compares **Option B (Materialized View)** vs. **D3 (Versioned Plain Table + Pre-Swap Total Check + Atomic Registry Flip)** on `f10m` (and month-grain D3 on `f100m`):

| Operation & Grain | Agg Rows (Compression) | Storage Size | Median Build / Refresh (ms) | Pre-Swap Total Check (ms) | Cutover / Swap (ms) | Total Wall Time (ms) | Reader Lock? | Pre-Swap Loud Validation? |
|---|---:|---:|---:|---:|---:|---:|---|---|
| **MV (day)** `REFRESH MATERIALIZED VIEW` (plain) @ 10M | 2,192,000 (4.6×) | 228 MB (143 MB heap + 85 MB idx) | 6,421 ms | N/A (cannot pre-check) | included | **6,421 ms** | **YES (`ACCESS EXCLUSIVE`, 6.4 s)** | **NO** |
| **MV (day)** `REFRESH MATERIALIZED VIEW CONCURRENTLY` @ 10M | 2,192,000 (4.6×) | 228 MB | **25,872 ms** | N/A (cannot pre-check) | included | **25,872 ms** | No (`EXCLUSIVE`, allows `SELECT`) | **NO** |
| **D3 table (day)** `CREATE TABLE agg_v2 AS ...` + check + flip @ 10M | 2,192,000 (4.6×) | **143 MB** (no unique idx needed) | 4,562 ms | 734 ms | **0.09 ms** | **5,296 ms** | **NO** | **YES** (exact sum/count before swap) |
| **MV (month)** `REFRESH MATERIALIZED VIEW` (plain) @ 10M | 72,000 (139×) | 8.0 MB | 4,120 ms | N/A | included | 4,120 ms | **YES (`ACCESS EXCLUSIVE`, 4.1 s)** | **NO** |
| **MV (month)** `REFRESH MATERIALIZED VIEW CONCURRENTLY` @ 10M | 72,000 (139×) | 8.0 MB | 4,366 ms | N/A | included | 4,366 ms | No | **NO** |
| **D3 table (month)** `CREATE TABLE agg_month_v2 AS ...` + check + flip @ 10M | 72,000 (139×) | **5.1 MB** | 4,138 ms | 587 ms | **0.09 ms** | **4,725 ms** | **NO** | **YES** |
| **D3 table (month)** `CREATE TABLE agg_month_100m AS ...` @ 100M | 72,000 (**1,389×**) | **5.1 MB** (**1,606×**) | 33,057 ms *(1 run)* | ~5,000 ms *(est.)* | **~0.1 ms** | **~38.1 s** | **NO** | **YES** |

### 2.4 `EXPLAIN (ANALYZE, BUFFERS)` Highlights (Four Key Mechanisms)

1. **Derived-expression cardinality misestimation (the 5.2× planner cliff on `f10m Q1b`):**
   - *Without `CREATE STATISTICS` (`f10m Q1b`):* `Parallel Seq Scan on f10m` finished in **541 ms** across 3 processes (`shared hit=3584 read=99520`), **but** Postgres estimated `rows=10000734` for `GROUP BY extract(isoyear ...), team, product` (actual: `10000` — off by **1,000×**). It rejected `HashAggregate`, forced an external merge `Sort` spilling `~122 MB × 3 = 366 MB` (`temp read=91548 written=91745`), plus `251 ms` JIT, totaling **5,700 ms**.
   - *With `CREATE STATISTICS` (`f10m Q1b`, still stock `work_mem=4MB`, 2 workers):* Planner estimated `rows=6070` (close to actual `10000`), chose `Partial HashAggregate` (`Batches: 1`, `Memory Usage: 3729–4753 kB`, **zero temp disk blocks**), and finished in **1,163 ms** (`EXPLAIN`) / **1,048 ms** (uninstrumented median).
2. **Physical scan-rate ceiling at 100M (`f100m Q1b` with expression stats):**
   - `Parallel Seq Scan on f100m` scanned `1,029,504` 8 kB blocks (8.05 GB) across 3 processes (leader + 2 workers) in **4,823 ms** (~1.67 GB/s from OS page cache); `Partial HashAggregate` (`Batches: 1`, 4.7 MB/worker) added ~5.5 s of CPU tuple-deforming and `extract()` evaluation → **10,347 ms** (`EXPLAIN`) / **9,163 ms** median (**5,501 ms** with 4 workers + `work_mem=64MB`). Even with zero disk spill and hot OS page cache, row-by-row heap scanning + expression evaluation across 100M rows cannot meet `< 2 s`.
3. **Why `count(distinct)` and D6 `GROUPING SETS` hit a wall early (`f10m Q3a` & `Q3c`):**
   - `f10m Q3a`: PG 16 cannot compute parallel partial `count(distinct)`; workers scan (`511 ms`) and external-sort all 10M rows by `(yr, team, product, dtext)` (`154 MB × 3 = 462 MB` temp spill, `temp written=115685`), then `Gather Merge` streams all 10M rows to a single-threaded `GroupAggregate` leader → **11,899 ms** (`EXPLAIN`) / **11,392 ms** median.
   - `f10m Q3c` (`GROUPING SETS ((1,2,3),(1,2),())`): Single-threaded `GroupAggregate` runs multiple sort/dedup passes over the 10M-row stream (`temp written=166500` ≈ **1.3 GB** temp I/O) → **25,370 ms** (`EXPLAIN`) / **24,932 ms** median (and already **2,789 ms** at 1M rows!).
4. **BRIN index selectivity (`f10m` & `f100m` `Q2d`):**
   - On append-only time-ordered rows, a **40 kB** BRIN index on `f10m(ts)` (280 kB on `f100m(ts)`) enabled `Parallel Bitmap Heap Scan` reading only `8,580` of `103,000` blocks for a 1-quarter filter (~8% selectivity) → **111 ms** at 10M and **869 ms** at 100M. However, BRIN does **not** accelerate full-history scans or non-time filters (`team IN (...)`).

### 2.5 What Could Not Be Measured Locally

- **TimescaleDB continuous aggregates (Option C):** Not installed on `eazybi-pg` (and per benchmark rules, no extensions were installed). Evaluated via dated `docs.timescale.com` / `docs.tigerdata.com` documentation.
- **`pg_duckdb`, `@duckdb/node-api`, ClickHouse, `pg_ivm`, and `nodejs-polars` (Options D, F, G):** Not installed in the local container; evaluated via dated official release notes, security advisories, and ClickBench / TPC-H benchmarks.

### 2.6 Cleanup Confirmation

```text
DROP SCHEMA bench_tmp CASCADE;
NOTICE:  drop cascades to 15 other objects (f1m, f10m, f100m, mv_day_10m, mv_month_10m, agg_v2, agg_month_v2, agg_month_100m, cube_agg_registry, 6 helper functions)
DROP SCHEMA
```
Verified via `SELECT nspname FROM pg_namespace ORDER BY 1;` (`bench_tmp` absent; only `information_schema`, `pg_catalog`, `pg_temp_5`, `pg_toast`, `pg_toast_temp_5`, `public` remain) and confirmed `public.sales_fact_1997` and `public.agg_sales_rag` remain untouched.

---

## 3. Evaluation of Options A–G

### Option A — SQL Executor ONLY, No Pre-Aggregation (+ PG Planner Hygiene)

- **What:** Ship spec Phase 1 (`src/lib/cube/exec/sql/`) without any pre-aggregation tables, paired with standard Postgres operational tuning for tabular fact tables: (1) `CREATE STATISTICS` on derived time expressions (`extract(isoyear ...)`, `(ts AT TIME ZONE 'UTC')::date`, etc.) + `team`/key dimensions; (2) moderate PG settings (`work_mem = 64MB`, `hash_mem_multiplier = 2.0–4.0`, `max_parallel_workers_per_gather = 4`); (3) an optional 40–280 kB `BRIN` index on append-only timestamp columns.
- **Mechanism:** Single-table `Parallel Seq Scan` (or `Parallel Bitmap Heap Scan` via BRIN for narrow `timeFilter` ranges) → `Partial HashAggregate` → `Gather` → `Finalize GroupAggregate` (PostgreSQL 16 docs, 2026). No joins, no pre-agg routing, no builder DDL.
- **Effort vs. Spec 5.8:** **0% of Section 5.8** (eliminates the entire largest subsystem — registry, builder, swap protocol, bitmask matcher, `CUBE_AGG_TOKEN`, build endpoint, R3 sizing). Only adds ~10 lines of DBA/DDL guidance (`CREATE STATISTICS`, optional BRIN, `work_mem`).
- **Maintenance & invalidation:** **Zero.** Always 100% live against source data; no stale-agg windows, no rebuild schedules, no extra storage (BRIN is 40–280 kB).
- **Measured latency per scale:**
  - **1M rows (MEASURED):** Additive UI query `Q1b` = **308 ms**; 30%-filtered `Q2b` = **159 ms**; day-grain `Q1` = **660 ms**; `count(distinct)` `Q3a` = **1,101 ms**; D6 `GROUPING SETS` `Q3c` = **2,789 ms** (only D6 `distinctCount` totals exceed 2 s).
  - **10M rows (MEASURED):** With expression stats: `Q1b` = **1,048 ms** (stock) / **653 ms** (tuned); 30% `team` `Q2b` = **324 ms** (tuned); 33% `ts` + BRIN `Q2c` = **392 ms**; 8% `ts` + BRIN `Q2d` = **111 ms**. **Fails `< 2 s`** on 2.19M-group `Q1` (**4,698 ms** tuned), `count(distinct)` `Q3a` (**7,686 ms** tuned / **11,392 ms** stock), and D6 `Q3c` (**24,932 ms** stock).
  - **100M rows (MEASURED):** Even tuned + stats, `Q1b` = **5,501 ms**, 30% `team` `Q2b` = **2,877 ms**, 33% `ts` + BRIN `Q2c` = **3,223 ms**, day-grain `Q1` = **15,275 ms**. Only narrow time slices (`Q2d` 8% + BRIN = **869 ms**) stay under 2 s. `count(distinct)` is **EXTRAPOLATED** at 90–160 s+.
- **Constraint fit:** Perfect fit on all constraints — one container, pure TS/Node (`pg` pool), 100% golden-parity and loud-validation compatible, zero mutating endpoints.
- **Verdict:** **`PARTIAL`** — **Sufficient and ideal up to ~10M rows for additive/filtered queries** (once expression statistics are present), making upfront Phase 2 premature at 1M–10M. **Not sufficient** at 100M rows or for 10M+ `count(distinct)` workloads.

---

### Option B — App-Managed PG Rollups (Materialized Views vs. D3 Versioned Plain Tables vs. Spec 5.8 RAG)

- **What:** Pre-aggregate the flat fact table inside PostgreSQL into a smaller rollup table (`sum`, `min`, `max`, `count(*) AS agg_fact_count`), queried by the same single-table SQL compiler. Three sub-variants exist:
  - **B1 — Plain PG `MATERIALIZED VIEW` + `REFRESH MATERIALIZED VIEW [CONCURRENTLY]`**
  - **B2 — Slimmed D3 Versioned Plain Tables (`agg_<cube>_<ver>`) + Pre-Swap Total Check + Atomic Registry Flip** *(spec Section 9.3 D3, stripped of Mondrian star-schema complexity)*
  - **B3 — `pg_ivm` extension (Incrementally Maintainable Materialized Views, `sraoss/pg_ivm`)**
- **Mechanism & D3 comparison (MEASURED):**
  - **B1 (`MATERIALIZED VIEW`)** fails both operationally and on speed at high cardinality: plain `REFRESH` holds an `ACCESS EXCLUSIVE` lock blocking all readers (**6,421 ms** at 10M day-grain); `REFRESH CONCURRENTLY` requires a plain-column `UNIQUE INDEX` (no expressions, no partial clause, fails on nullable grouping keys unless PG 15+ `NULLS NOT DISTINCT` is used — PostgreSQL 16 docs, 2026) and performs a full temp-table diff (**25,872 ms** at 10M day-grain, **4.9× slower than D3**, plus 85 MB unique-index bloat). Worst of all, **neither MV refresh mode can execute spec 5.8.2's pre-swap total verification before exposing new data to readers**.
  - **B2 (Slimmed D3 versioned plain table)** directly confirms **D3**: `CREATE TABLE agg_<cube>_<ver> AS SELECT ... GROUP BY ...` (**4,562 ms** at 10M day-grain; **4,138 ms** at 10M month-grain; **33.1 s** at 100M month-grain) → pre-swap `sum`/`count` total verification against the fact view (**734 ms** at 10M) → atomic single-row `UPDATE cube_agg_registry` (**0.09 ms**) → drop old version afterward (with `42P01` single-retry fallback to fact SQL). **Zero reader locks, zero unique-index bloat, full loud pre-swap validation.**
  - **B3 (`pg_ivm`)** maintains views eagerly via triggers inside base-table transactions (`sraoss/pg_ivm`, GitHub docs, 2025/2026). It requires a custom PG extension (not in stock `postgres:16`), special dump/upgrade scripts (`pg_ivm_dump_metadata`), imposes heavy write amplification on bulk ETL imports, and bans `CASE`/non-strict target expressions (which spec 5.3.2's `LATERAL` date-event view relies on). **Not fitting.**
- **Effort vs. Spec 5.8:** **~40–50% less code than full Mondrian-inspired Section 5.8** when built specifically for a **tabular** model. Because there are no star-schema dimension tables or foreign keys, a slimmed tabular D3 rollup drops multi-table FK validation, collapsed-level star-join checks, and bitmask complexity — reducing routing to a ~50-line set-inclusion check (`requiredLevels ⊆ agg.levels && requiredMeasures ⊆ agg.measures && !hasDistinctCount && stampMatches`) plus the versioned `CREATE TABLE AS` + total check + registry pointer flip.
- **Maintenance & invalidation:** Driven by the existing `source_refresh` stamp (D5: `def.updatedAt | refreshed_at | row_count`, never query-time `now()`). Stale stamp → loud `E_AGG_STALE` log + automatic fallback to fact SQL. Rebuild triggered post-import or via scheduled `POST /api/cubes/agg/build` (`CUBE_AGG_TOKEN`).
- **Measured latency per scale:**
  - **1M rows:** Unnecessary (raw PG is already 124–660 ms).
  - **10M rows (MEASURED):** Day-grain `agg_v2` (2.19M rows, 4.6× compression) → **253 ms** (`Q1b`); month-grain `agg_month_v2` (72k rows, 139× compression) → **21.3 ms** (`Q1b`) / **10.9 ms** (`Q2b`). Rebuild: **4.7–5.3 s**.
  - **100M rows (MEASURED):** Month-grain `agg_month_100m` (72k rows, **1,389×** compression, 5.1 MB) → **22.9 ms** (`Q1b`, **400×** faster than stock+stats PG); day-grain stays ~2.19M rows → **~253 ms**. Rebuild: **33.1 s** (month) / ~45–60 s (day).
  - **Key blind spot:** **Does NOT accelerate `distinctCount`** (non-additive across arbitrary group rollups; spec 5.3.8 forces `NO MATCH` → raw fact SQL).
- **Constraint fit:** Full fit — one container, pure TS + standard `postgres:16`, 100% golden parity (`agg` vs. `fact` parity invariant), loud pre-swap validation, honors `cubeScope` by auto-including `team` (D5).
- **Verdict:** **`FITTING`** *(specifically **B2: slimmed tabular D3 versioned tables**; **B1 MV** and **B3 `pg_ivm`** rejected)* — Minimum-sufficient acceleration for 10M+–100M additive queries, **but should be trigger-gated rather than built ahead of 10M+ demand**.

---

### Option C — TimescaleDB Continuous Aggregates

- **What:** Convert the fact table into a TimescaleDB hypertable partitioned by `ts` and declare `CREATE MATERIALIZED VIEW ... WITH (timescaledb.continuous)` rollups with automatic incremental refresh policies (builds on [research-olap-alternatives.md](../research-olap-alternatives.md) §11).
- **Mechanism:** Tracks invalidated time chunks on `INSERT`/`UPDATE`/`DELETE` and recomputes only changed `time_bucket` windows in background jobs; optional real-time aggregates union materialized history with recent un-materialized rows (disabled by default since TimescaleDB v2.13 via `timescaledb.materialized_only = true` — `docs.timescale.com` / `docs.tigerdata.com`, 2025/2026); `timescaledb.finalized` (v2.7+) supports `DISTINCT`/`FILTER` at fixed grain.
- **Effort vs. Spec 5.8:** Replaces custom invalidation/rebuild code for time-series cubes, **but** requires swapping the PostgreSQL Docker image (`postgres:16` → `timescale/timescaledb`), migrating source tables to hypertables, and still needs a query-routing layer in `exec/sql/` to choose between the continuous aggregate view and the raw hypertable (unless every query targets the CAGG directly, which breaks arbitrary dimension coverage).
- **Maintenance & invalidation:** Automatic incremental chunk refresh — superior to full D3 table rebuilds ONLY when fact tables reach 100M+ rows with continuous small appends (where a 33–60 s full rebuild becomes too frequent).
- **Hard constraints (verified via `docs.timescale.com` / `docs.tigerdata.com`, 2025/2026):**
  1. **Mandatory `time_bucket` on the time partition column:** Cannot accelerate non-time cubes or roll up across non-bucketable expressions without a day-bucket base; hierarchical CAGGs require outer buckets to be exact multiples of inner buckets.
  2. **Immutable functions requirement:** `SELECT`/`GROUP BY`/`HAVING` functions must be `IMMUTABLE` (experimental mutable support exists with consistency warnings) — timezone-sensitive or custom transforms must be strictly immutable UTC expressions.
  3. **No Row-Level Security (RLS) on the queried hypertable** and no security-barrier views (compatible with our current app-layer `cubeScope`, but permanently blocks future DB-level RLS on the hypertable).
  4. **No pre-swap total verification hook** before updated chunks become visible, and separate retention policies do not cascade automatically.
- **Latency per scale:** *Could not be measured locally (TimescaleDB not installed).* Query latency against a materialized day/month CAGG matches Option B's pre-agg table size (**~20–250 ms**, inferred from Option B measurements at identical 72k–2.19M row sizes); incremental refresh of 1 day of new tickets out of 100M rows touches ~0.1% of chunks (**sub-second to low seconds**, cited architecture).
- **Constraint fit:** One app container preserved, **but** changes the database image dependency (`timescale/timescaledb` instead of stock `postgres:16`), cannot cover non-time cubes or multi-date `LATERAL` fact views cleanly, and lacks D3's pre-swap loud total check.
- **Verdict:** **`PARTIAL`** — Credible **future optimization** only if a 100M+ append-only time-series table outgrows periodic full D3 rebuilds (~33–60 s). Overkill and too restrictive as a general replacement for Option A/B at 1M–10M.

---

### Option D — `pg_duckdb` / DuckDB In-Process (`@duckdb/node-api` + `postgres` Extension)

- **What:** Execute analytical scans via DuckDB's vectorized columnar engine either (D1) **inside PostgreSQL** via `duckdb/pg_duckdb` (v1.0.0 released 2025-09-03; v1.1.1 released 2025-12-18 — `github.com/duckdb/pg_duckdb`), or (D2) **inside Node.js** via `@duckdb/node-api` (Neo client, stable 1.4.4) with the `postgres` extension (`ATTACH ... TYPE postgres`).
- **Mechanism:**
  - **D1 (`pg_duckdb`):** Intercepts analytical `SELECT` plans inside a PG backend and runs DuckDB's vectorized operators over PG heap pages (or external Parquet files). Reported benchmarks: **2.4×–7×** overall speedup on TPC-H over native PG, and **10×–1,500×** on complex multi-join/scan queries (MotherDuck / RockData / BenchBox, 2025–2026). **Crucial caveat:** Over native PG tables, `pg_duckdb` still reads PG's row-oriented heap (no native columnar compression), maps PG wide `numeric` to `double precision` (risking precision drift against spec 3.4's `1e-9` parity tolerance!), has per-backend memory limits (not global), and requires a custom PG image/extension (`github.com/duckdb/pg_duckdb`, 2025–2026).
  - **D2 (`@duckdb/node-api` + `postgres` extension):** Runs embedded DuckDB inside the Next.js container (`node:22-alpine` is supported via prebuilt `linux_amd64_musl` / `linux_arm64_musl` bindings in `@duckdb/node-bindings`, though DuckDB docs note lower throughput on `musl` vs. `glibc`, 2025–2026). **Architectural catch for PG sources:** DuckDB's `postgres` extension pushes filters, projections, and single-DB aggregates **back down to PostgreSQL** (`duckdb.org`, 2025/2026) — meaning without exporting/copying the table into local DuckDB/Parquet files (a second synced data store!), it either runs on PG anyway or streams 805 MB–8 GB over TCP per query!
  - **Supply-chain & memory governance (verified):** On **2025-09-08**, phishing via `npmjs.help` compromised `@duckdb/node-api@1.3.3`, `@duckdb/node-bindings@1.3.3`, `duckdb@1.3.3`, and `@duckdb/duckdb-wasm@1.29.2` with crypto-interception malware (**GHSA-w62p-hx95-gf2c**; patched in `>=1.3.4` / `1.30.0`). Any production adoption requires exact version pinning, lockfile integrity verification, and SBOM/checksum gating. In long-running Node servers, DuckDB also requires explicit `SET memory_limit`, `SET temp_directory`, and periodic `CALL postgres_clear_cache()` to prevent native RSS growth outside V8 (`duckdb/duckdb-postgres` #361, 2025-08; DuckDB docs, 2026).
- **Effort vs. Spec 5.8:** Lower SQL-compiler effort than 5.8 if using `pg_duckdb` transparently, **but** higher packaging/ops/parity verification effort (custom PG image or Next.js standalone native `.node` bundling + `serverExternalPackages` + decimal-parity audit + supply-chain controls).
- **Maintenance & invalidation:** `pg_duckdb` over PG heap has zero invalidation lag; local DuckDB/Parquet copy in Node reintroduces full sync/invalidation complexity.
- **Cited latency per scale (ClickBench 100M rows, `c6a.4xlarge`, 2025–2026):** Standalone DuckDB achieves **~348 ms median** on 100M rows (19 GiB compressed native/Parquet); over PG heap (`pg_duckdb`), expect **~2.4×–7×** faster than PG (roughly **~100–400 ms** at 1M, **~150–1,500 ms** at 10M incl. `count(distinct)`, and **~1–3 s** at 100M without Parquet migration — **CITED / INFERRED** from TPC-H/ClickBench ratios).
- **Constraint fit:** Violates stock `postgres:16` simplicity (`pg_duckdb`) or introduces a native C++ engine + second storage/sync layer in the Next.js Alpine container (`@duckdb/node-api`), plus `numeric → double` parity risk.
- **Verdict:** **`PARTIAL`** — Not justified as the primary execution path at 1M–10M rows where plain PG + stats already meets `< 2 s`. **Worth keeping as a triggered escape hatch** (specifically `pg_duckdb` if ad-hoc 100M `count(distinct)` ever breaches timeouts, and `@duckdb/node-api` for R2 >50k CSV uploads if PG staging is ruled out).

---

### Option E — Report-Level Materialization (Result-Grid Cache for Saved `CubeQuery` Definitions)

- **What:** Cache the **output grid** (`ExecutorGrid` / serialized `CubeResult`) of executed `CubeQueryV2` queries (especially saved dashboard/report queries) in Postgres (`cube_result_cache` table) or an in-process LRU, keyed by `(cubeId, canonicalQueryHash, sortedTeamsScope, sourceStamp)`. **Orthogonal to Options A–D — complements any executor.**
- **Mechanism:** Because `CUBE_LIMITS.maxCells = 40,000` and `maxRows = 1,000`, every result grid is tiny (typically 5–50 KB JSON). Before running SQL, look up `(cubeId, hash(preparedQuery), scopeKey, sourceStamp)`:
  - **Hit:** Return cached grid in **< 5 ms** (measured/standard PG primary-key lookup or in-memory Map hit — zero fact-table scan!).
  - **Miss:** Run the underlying executor (Option A or B), store the result under the current `sourceStamp`, return it.
  - **Optional pre-warm:** After a source refresh (`source_refresh` update), a background hook re-executes the N saved `<QueryCube>` definitions (e.g., 10–30 dashboard widgets) so every morning dashboard load is a 100% cache hit.
- **Why this matters uniquely for our benchmarks:** Pre-aggregation (Option B / spec 5.8) **cannot accelerate `count(distinct)` or D6 `GROUPING SETS` totals** (which took **11.4 s** / **24.9 s** at 10M rows). Option E caches the **exact finished grid** including `distinctCount`, calculated measures, and deduplicated totals — turning a 25 s saved report into a **< 5 ms** hit!
- **Effort vs. Spec 5.8:** **~10–15% of Section 5.8** (~100–150 lines of TypeScript; no DDL builder, no bitmask matcher, no `agg_fact_count` reconstruction, no total-check protocol).
- **Maintenance & invalidation:** **Exact, stamp-based** — reuses the exact `source_stamp = "${def.updatedAt}|${source_refresh.refreshed_at}|${source_refresh.row_count}"` (spec D5) and per-scope keying already proven in `src/lib/cube/live-facts.ts:36-76` (`${cubeId}:${sortedTeamsScope}`), so cross-team leakage is impossible by construction.
- **Latency per scale:** **< 5 ms** (cache hit, **DESIGN / STANDARD**) across **1M, 10M, and 100M** for all saved reports, dashboards, and repeated queries; **0% speedup** for cold ad-hoc exploratory queries in the report builder (cache miss falls through to Option A/B).
- **Constraint fit:** 100% fit — one container, pure TS, zero golden-master risk (caches exact executor output), respects `cubeScope` and loud-validation (errors are never cached; stale stamps are never served).
- **Verdict:** **`FITTING` (orthogonal complement)** — Highest speedup-per-LOC in the entire design space; uniquely solves repeated `distinctCount`/D6 reports and dashboard fan-out. Must be paired with Option A (up to 10M) or Option B (10M–100M) for cold ad-hoc queries.

---

### Option F — ClickHouse Re-Check (Spec 4.2 / 9.2 Option D)

- **What:** Run ClickHouse as a dedicated columnar OLAP database alongside PostgreSQL, replicating the flat fact table into a `MergeTree` table and adding a ClickHouse SQL dialect to `exec/sql/`.
- **Mechanism:** Columnar storage + vectorized SIMD execution + primary-key sparse granules (`MergeTree`). On ClickBench's 100M-row, 105-column `hits` table (`c6a.4xlarge`, 16 vCPU, 32 GiB RAM), ClickHouse achieves a **0.148 s (148 ms) median** hot-query time at **14.2 GiB** compressed footprint (`benchmark.clickhouse.com`, 2025–2026) — easily handling 100M ad-hoc `GROUP BY` and `count(distinct)` queries sub-second.
- **Effort vs. Spec 5.8:** **Higher total lifecycle effort** than 5.8: requires deploying/securing a second stateful database service, building a reliable PG→ClickHouse CDC/sync pipeline with atomic freshness stamps, maintaining a second SQL dialect in `exec/sql/render.ts` (contradicting spec 9.1 #1), and certifying decimal/UTC/ISO-week parity against Postgres and JS.
- **Maintenance & invalidation:** Separate backup, monitoring, upgrade, and credential surface; CDC lag creates eventual-consistency windows that complicate strict `source_stamp` parity.
- **Constraint fit:** **Violates binding architectural constraints** — breaks single-DB operational simplicity (`CLAUDE.md` / spec 1.3.1, 1.3.5 YAGNI) for a small internal team-lead user base. At 1M–10M rows, Option A (+ Option E) is already sub-second; at 100M rows, slimmed Option B (23 ms additive) + Option E (5 ms saved `distinctCount`) cover the vast majority of workloads inside existing PostgreSQL.
- **Verdict:** **`NOT FITTING`** — **Confirms spec 4.2 and 9.2 Option D rejection.** Reopen *only* if the product grows past 100M+ rows *and* requires sub-second ad-hoc (un-cached) `count(distinct)` exploration across arbitrary un-rolled-up columns.

---

### Option G — Raising the In-Memory Cap (Arrow / `nodejs-polars` in Node.js)

- **What:** Replace or extend the 50,000-row cap on the in-memory path (`definition-store.ts:45,102`) by adopting a Rust/Arrow columnar engine in Node.js (`nodejs-polars` `0.26.x`, actively maintained in 2026 via `napi-rs` with Linux x64/musl prebuilts — `github.com/pola-rs/nodejs-polars`, 2026) or `apache-arrow` JS.
- **Mechanism:** Keeps fact columns in off-heap Arrow buffers managed by Rust rather than V8 heap objects, avoiding V8's ~1.4–2 GB GC/heap ceiling. Cited benchmarks show `nodejs-polars` ingesting and aggregating **1M rows in ~0.4–0.8 s** with minimal V8 heap delta (2025–2026).
- **Why it does not fit our tabular `pg` problem:**
  1. **Our existing JS engine is *already* columnar** (`CubeIndex` uses `Int32Array` / `Float64Array` / CSR postings — ~6 MB at 50k rows, `fact-index.ts:13`). The bottleneck is not JS arrays at 50k; it is **loading 1M–100M rows from Postgres over TCP into a single web app container's RAM** (80 MB at 1M, 805 MB at 10M, 8.05 GB at 100M — multiplied across per-scope `cubeScope` caches in `live-facts.ts`, which holds up to 32 entries!).
  2. **Strictly worse than PG SQL at 1M+ for `pg` sources:** Plain Postgres already aggregates 1M rows in **124–308 ms** (MEASURED) with zero network transfer of raw facts and zero Node memory footprint.
  3. **Massive parity & maintenance cost:** Requires rewriting `eval-cell.ts` / `axes.ts` (including UTC ISO-week rules, `(none)` ordering, empty-set `null` semantics, `distinctCount` empty-string stripping) onto Polars expressions — introducing a **third** executor that must pass `golden:check` and `parity:check`, plus native Rust binary packaging inside `node:22-alpine`.
- **Latency per scale:** **1M rows:** ~400–800 ms compute (**CITED**, excl. PG→Node transfer); **10M rows:** ~2–5 s compute + ~1–2 GB off-heap RAM per scope (risks container OOM under concurrent Next.js SSR); **100M rows:** **not feasible** in a single Next.js web container (~8–15 GB RAM).
- **Constraint fit:** Fits one container physically, **but** threatens Next.js container memory stability, adds native addon build complexity, and duplicates the SQL executor (violating "the one chain" & YAGNI).
- **Verdict:** **`NOT FITTING`** — Keep the 50k cap for `csv`/`api` in-memory sources and execute large sources where the data already lives (PostgreSQL).

---

## 4. Decision Table (Scale × Options A–G)

Target threshold: **< 2,000 ms interactive latency (ASSUMED)**.  
Cells distinguish **additive/filtered queries (`sum`/`count`/`avg`)** from **ad-hoc `count(distinct)`** where behavior diverges.

| Scale | **A: Plain PG SQL (+ expr stats & tuning)** | **B: Slimmed D3 PG Rollups** *(vs. MV)* | **C: TimescaleDB CAGGs** | **D: `pg_duckdb` / DuckDB Node** | **E: Report Result Cache** *(orthogonal)* | **F: ClickHouse** | **G: Node Polars / Arrow** |
|---|---|---|---|---|---|---|---|
| **1M rows** (80 MB) | **sufficient (measured)** — 124–660 ms additive; 1,101 ms `distinct`; only D6 `GROUPING SETS` hits 2,789 ms | **sufficient (measured)** — overkill at 1M; plain PG already < 0.7 s | **sufficient (cited)** — overkill; unnecessary PG image swap | **sufficient (cited)** — ~0.1–0.4 s, but unnecessary ops/precision risk | **sufficient (cited/design)** — < 5 ms on saved reports (covers D6 `distinct` too); misses ad-hoc | **sufficient (cited)** — massive ops overkill; violates 1-container simplicity | **sufficient (cited)** — ~0.4–0.8 s, but worse than PG SQL + 3rd engine parity burden |
| **10M rows** (805 MB) | **sufficient (measured) for additive/filtered** (324–1,048 ms with expr stats & tuning); **not sufficient (measured)** for ad-hoc `distinct` (7.7–11.4 s) or 2.2M-group `Q1` (4.7 s) | **sufficient (measured) for additive** (11–253 ms; D3 rebuild 4.7–5.3 s vs. MV `CONCURRENTLY` 25.9 s); **not sufficient** for `distinct` | **sufficient (cited) for time-bucket additive** (~20–250 ms); **not sufficient** for arbitrary non-time cubes / `distinct` | **sufficient (cited)** — ~0.2–1.5 s incl. `distinct`, but custom PG image / `numeric→double` / supply-chain pinning | **sufficient (cited/design)** — < 5 ms for saved reports (incl. 25 s D6 `distinct`!); **not sufficient** alone for cold ad-hoc | **sufficient (cited)** — sub-second, but violates single-DB/YAGNI constraints | **not sufficient (cited/arch)** — ~1–2 GB RAM per scope risks Next.js container OOM + PG transfer cost |
| **100M rows** (8.05 GB) | **not sufficient (measured)** — 5.5 s full scan, 2.9 s 30%-filtered (even tuned + stats); only narrow 8% BRIN slice passes (869 ms) | **sufficient (measured) for additive** (22.9 ms month-grain, ~253 ms day-grain; 33 s build); **not sufficient** for ad-hoc `distinct` | **sufficient (cited) for time-bucket additive** (incremental refresh shines at 100M+); **not sufficient** for non-time / arbitrary `distinct` | **sufficient (cited)** — DuckDB 348 ms median (ClickBench 100M); `pg_duckdb` ~1–3 s over PG heap | **sufficient (cited/design)** — < 5 ms for saved dashboards/reports; **not sufficient** alone for cold ad-hoc | **sufficient (cited)** — 148 ms median (ClickBench 100M), but breaks 1-container / single-DB rule | **not sufficient (cited/arch)** — 8+ GB table exceeds single Node web container memory |

### Minimum-Sufficient Recommendation per Scale

- **At 1M rows:** **Option A only** (Phase 1 SQL executor + `CREATE STATISTICS` + optional **Option E** if `distinctCount` with D6 totals is used on saved dashboards). **Zero pre-aggregation needed.**
- **At 10M rows:** **Option A** (with mandatory `CREATE STATISTICS` on derived time expressions + `work_mem=64MB`, 4 parallel workers + BRIN on append-only `ts`) **+ Option E** (stamp- and scope-keyed report result cache for dashboards & `distinctCount`/D6). **Pre-aggregation is still NOT needed** unless cold ad-hoc queries routinely scan >10M rows without filters or return high-cardinality day-level grids.
- **At 100M rows:** **Option B (Slimmed Tabular D3 versioned rollup tables) + Option E** (for saved `distinctCount` reports). If 100M+ incremental append frequency makes 33–60 s full D3 rebuilds too slow, evaluate **Option C (TimescaleDB)**; if cold ad-hoc 100M `count(distinct)` becomes a core requirement, evaluate **Option D (`pg_duckdb`)**.

---

## 5. Recommendation & Reconciliation with Spec v1.4

### 5.1 Proposed Strategy (for Owner Decision — Not Applied Anywhere)

1. **Adopt NOW (Phase 1):**
   - Build the **Phase 1 SQL executor (Option A)** as designed, and add a short **PostgreSQL Tabular Tuning Contract** to Phase 1:
     - Automatically (or via migration/source-registration helper) create extended **expression statistics** (`CREATE STATISTICS`) on derived time expressions (`extract(isoyear ...)`, UTC date) + high-use grouping columns (`team`, `product`) for every registered `pg` source, followed by `ANALYZE`. Our benchmarks proved this single DDL statement delivers a **5.2× speedup** at 10M rows (5,456 ms → 1,048 ms) by preventing catastrophic external-sort misplans.
     - Document recommended PG settings (`work_mem = 64MB`, `max_parallel_workers_per_gather = 4`) and optional `BRIN(ts)` indexing for append-only event tables (40–280 kB, 3×–10× faster time-filtered queries).
   - Add **Option E (stamp- and scope-keyed result-grid cache, ~100–150 LOC)** — optionally in Phase 1 or Phase 1.5 — keyed on `(cubeId, canonicalQueryHash, sortedTeamsScope, sourceStamp)`. This reuses the exact `source_refresh` stamp from D5, closes the **D6 / `distinctCount` latency hole** for dashboards and saved reports, and eliminates redundant dashboard fan-out at ~10% of the effort of Section 5.8.
2. **Defer & Slim Section 5.8 (Phase 2 — PROPOSED PHASE CHANGE):**
   - **Do NOT build Section 5.8 immediately after Phase 1.** Make Phase 2 **trigger-gated**: activate it only when a real `pg` source exceeds **~10M rows** OR Phase 1 `npm run cube:bench` / production `cube.sql.execute` telemetry breaches the `< 2 s` interactive target on additive queries.
   - **Ship Phase 3 (CQL + three-ways `/api/v1/cubes*` & MCP, after R1) BEFORE Phase 2**, delivering user/API/MCP value first without investing in pre-agg machinery that 1M–10M tabular sources do not need.
   - When Phase 2's trigger does fire, build the **slimmed tabular D3 version (Option B2)** rather than a full Mondrian RAG clone: drop star-schema FK validation, multi-table discovery, and complex bitmask machinery in favor of flat-table level/measure subset matching over versioned `agg_<cube>_<ver>` tables + pre-swap total check + `0.1 ms` registry flip.
3. **Keep as Documented Deferred Triggers (No Action Now):**
   - **Option C (TimescaleDB CAGGs):** Trigger = 100M+ strictly time-series table where periodic full D3 rebuilds (~33–60 s) exceed the refresh window.
   - **Option D (`pg_duckdb` / `@duckdb/node-api`):** Trigger = ad-hoc 100M `count(distinct)` breaching timeout (`pg_duckdb`, with decimal-parity verification) OR R2 (>50k CSV uploads where PG staging is ruled out, with strict `GHSA-w62p-hx95-gf2c` version pinning + checksum verification).
   - **Options F (ClickHouse) & G (Node Polars/Arrow):** Remain **REJECTED**.

### 5.2 Explicit Reconciliation with Spec v1.4 Section 9 (D3, D6, and Phase 2)

| Spec v1.4 Item | Audit Verdict (v1.4) | Empirical Reconciliation from This Research |
|---|---|---|
| **9.2 Option D (ClickHouse)** | REJECT | **CONFIRMED.** Even at 100M rows, slimmed PG D3 rollups (23 ms additive) + Option E (5 ms saved reports) meet interactive targets inside PostgreSQL without a second DBMS. |
| **9.3 D3 (`agg_<cube>_<ver>` versioned tables vs. `MATERIALIZED VIEW`)** | ADOPT versioned plain tables + pre-swap total check + atomic registry flip; REJECT `MATERIALIZED VIEW` | **STRONGLY CONFIRMED (MEASURED).** At 10M day-grain (2.19M rows), D3 total rebuild + total check + `0.09 ms` flip took **5,296 ms** (143 MB, zero read lock, loud pre-swap validation) vs. **25,872 ms** for `REFRESH MATERIALIZED VIEW CONCURRENTLY` (228 MB, 4.9× slower, no pre-swap check, nullable-key unique-index trap) and **6,421 ms** `ACCESS EXCLUSIVE` reader-blocking lock for plain `REFRESH`. |
| **9.3 D6 (`GROUPING SETS` / rollup SQL in Phase 1 for non-additive `distinctCount`/`avg` totals)** | ADOPT `GROUPING SETS` / sibling rollup SQL in Phase 1 | **REFINED — MEASURED PERFORMANCE WARNING.** Semantically D6 remains required for deduplicated `distinctCount` totals under Grid Seam, **but** PG 16 executes `GROUPING SETS` + `count(distinct)` via multi-pass external sorting: **2,789 ms** at 1M rows (2.5× slower than `Q3a` = 1,101 ms) and **24,932 ms** at 10M rows (2.2× slower than `Q3a` = 11,392 ms, nearly breaching `CUBE_SQL_TIMEOUT_MS = 30 s`!). **Proposed refinement to D6:** (1) compute `avg` totals in JS from SQL `(sum, count)` pairs without `GROUPING SETS`; (2) emit `GROUPING SETS` (or parallel sibling total queries) **only** when both `distinctCount` AND visible totals are requested; (3) pair with Option E result caching so saved reports with `distinctCount` totals never re-pay the 25 s sort. |
| **Section 6 Phase 2 (5.8 pre-agg)** | Mandatory Phase 2 before Phase 3 | **PROPOSED PHASE CHANGE (owner approval required).** Plain PG + `CREATE STATISTICS` + tuning already achieves **324–1,048 ms** at 10M additive rows, and 5.8 provides **zero** speedup for `distinctCount`. Propose moving Phase 2 to a **trigger-gated, slimmed tabular D3 phase** after Phase 3 (triggered at >10M rows or >2 s measured additive latency in `cube:bench`). |

### 5.3 What Would Change in `docs/cube-engine-spec.md` If Accepted

1. **Section 5.3 (Phase 1):** Add expression `CREATE STATISTICS` DDL requirement on `pg` source registration, recommended PG session/server settings (`work_mem`, parallel workers), optional `BRIN` guidance, and the **D6 refinement** (`(sum, count)` for `avg` totals; gate `GROUPING SETS` strictly to `distinctCount` + totals).
2. **Section 5.1 / 9.1 #24:** Promote stamp- and scope-keyed SQL result-grid caching (**Option E**) from `DEFER` to a lightweight Phase 1/1.5 optional addition.
3. **Section 5.8 & Section 6 (Phase 2):** Re-order Phase 3 ahead of Phase 2, gate Phase 2 on the `>10M rows` / `>2 s additive` trigger, and trim 5.8's star-schema/FK baggage to the slimmed tabular D3 protocol.
4. **Section 7.3 (R3):** Fold `CREATE STATISTICS` + compression ratio measurements from this note directly into R3.

---

## 6. Sources (Dated)

- **PostgreSQL 16 Official Documentation — `REFRESH MATERIALIZED VIEW`, Locking & Unique Index Requirements:** https://www.postgresql.org/docs/16/sql-refreshmaterializedview.html (verified 2026-12-15).
- **PostgreSQL 16 Official Documentation — Parallel Query (`max_parallel_workers_per_gather`), Resource Consumption (`work_mem`, `hash_mem_multiplier`), & Extended Expression Statistics (`CREATE STATISTICS`):** https://www.postgresql.org/docs/16/runtime-config-resource.html and https://www.postgresql.org/docs/16/sql-createstatistics.html (verified 2026-12-15).
- **TimescaleDB / TigerData Documentation — Continuous Aggregates (About, Real-Time Aggregates default change in v2.13, Finalized CAGGs, Restrictions on `time_bucket`, `IMMUTABLE` functions, & RLS):** https://docs.timescale.com/use-timescale/latest/continuous-aggregates/ (redirects to `docs.tigerdata.com`; verified 2026-12-15).
- **`pg_duckdb` GitHub Repository & Releases (v1.0.0 released 2025-09-03; v1.1.1 released 2025-12-18; limitations on PG heap storage, `numeric→double`, per-backend memory):** https://github.com/duckdb/pg_duckdb and https://github.com/duckdb/pg_duckdb/releases (verified 2026-12-15).
- **`pg_duckdb` Benchmarks (MotherDuck / RockData / BenchBox TPC-H 2.4×–7× overall, 10×–1,500× complex scans):** https://motherduck.com/blog/ (pg_duckdb 1.0 launch, 2025-09-03) and https://benchbox.dev/ (verified 2026-12-15).
- **DuckDB Node.js Neo Client (`@duckdb/node-api` 1.4.4, Linux glibc & Alpine/musl prebuilts) & PostgreSQL Extension Pushdown / Memory Docs:** https://duckdb.org/docs/stable/clients/nodejs/overview and https://duckdb.org/docs/stable/core_extensions/postgres (verified 2026-12-15).
- **DuckDB npm Supply-Chain Security Advisory (`GHSA-w62p-hx95-gf2c`, incident 2025-09-08, advisory 2025-09-09; affected `@duckdb/node-api@1.3.3`, `duckdb@1.3.3`, `@duckdb/duckdb-wasm@1.29.2`; patched `>=1.3.4`/`1.30.0`):** https://github.com/duckdb/duckdb-node/security/advisories/GHSA-w62p-hx95-gf2c (verified 2026-12-15).
- **`duckdb-postgres` Native Memory Growth Issue #361 (2025-08, closed):** https://github.com/duckdb/duckdb-postgres/issues/361 (cited in [research-olap-alternatives.md](../research-olap-alternatives.md), 2026-12-15).
- **`pg_ivm` (SRA OSS Incremental View Maintenance for PostgreSQL — SQL & operational limitations):** https://github.com/sraoss/pg_ivm (verified 2026-12-15).
- **ClickBench Official Benchmark Results (100M-row `hits` dataset on AWS `c6a.4xlarge`: ClickHouse 0.148 s median / 14.2 GiB; DuckDB 0.348 s median / 19 GiB vs. PostgreSQL):** https://benchmark.clickhouse.com/ (verified 2026-12-15).
- **`nodejs-polars` GitHub Repository & npm (`0.26.x`, `napi-rs` Rust/Arrow bindings, Linux musl/glibc prebuilts, 1M-row off-heap benchmarks):** https://github.com/pola-rs/nodejs-polars (verified 2026-12-15).
- **Local Repository Evidence:** `docs/cube-engine-spec.md` (v1.4, 2026-12-15), `docs/research-olap-alternatives.md` (2026-12-15), `src/lib/cube/definition-store.ts` (lines 45, 102), `src/lib/cube/fact-index.ts` (line 13), `src/lib/cube/live-facts.ts` (lines 36–76), `Dockerfile` (`node:22-alpine`).

---

## Appendix A — Exact Benchmark SQL & Reproduction Script

### A.1 Table Generation (`bench_tmp.f1m`, `f10m`, `f100m`)

```sql
CREATE SCHEMA bench_tmp;

-- Repeated for N = 1_000_000 (f1m), 10_000_000 (f10m), 100_000_000 (f100m):
CREATE TABLE bench_tmp.f10m AS
SELECT
  '2023-01-01 00:00:00+00'::timestamptz
    + ((i * 94608000 / 10000000) + ((i * 31) % 86400)) * interval '1 second' AS ts,
  'team_' || (i % 10) AS team,
  'prod_' || ((i / 10) % 200) AS product,
  'ref_'  || (i % 500000) AS other,
  ((i % 10000) / 100.0)::numeric(10,2) AS amount,
  'usr_'  || ((i * 7919) % 50000) AS dtext
FROM generate_series(1::bigint, 10000000::bigint) AS g(i);
VACUUM ANALYZE bench_tmp.f10m;
```

### A.2 Non-Pruning Timing Harness

Every aggregate column (`s`, `c`, `a`, and `d`) is referenced in the outer `SELECT` so PostgreSQL cannot prune aggregate evaluation:

```sql
CREATE OR REPLACE FUNCTION bench_tmp.run_bench(
  lbl text, inner_sql text, has_distinct boolean DEFAULT false, runs int DEFAULT 3
) RETURNS TABLE(label text, run_no int, ms numeric, rows_out bigint) LANGUAGE plpgsql AS $$
DECLARE
  t0 timestamptz; t1 timestamptz; cnt bigint; wrapper text; i int;
BEGIN
  IF has_distinct THEN
    wrapper := 'SELECT count(*) + ((coalesce(sum(s),0)+coalesce(sum(c),0)+coalesce(sum(a),0)+coalesce(sum(d),0))*0)::bigint FROM (' || inner_sql || ') _q';
  ELSE
    wrapper := 'SELECT count(*) + ((coalesce(sum(s),0)+coalesce(sum(c),0)+coalesce(sum(a),0))*0)::bigint FROM (' || inner_sql || ') _q';
  END IF;
  FOR i IN 1..runs LOOP
    t0 := clock_timestamp();
    EXECUTE wrapper INTO cnt;
    t1 := clock_timestamp();
    label := lbl; run_no := i;
    ms := round((extract(epoch FROM (t1 - t0)) * 1000)::numeric, 2);
    rows_out := cnt;
    RETURN NEXT;
  END LOOP;
END;
$$;
```

### A.3 Core Benchmark Queries (`<tbl>` = `f1m` | `f10m` | `f100m`)

```sql
-- Q1: Canonical high-grain (day + team + product)
SELECT (ts AT TIME ZONE 'UTC')::date AS day, team, product,
       sum(amount) s, count(*) c, avg(amount) a
FROM bench_tmp.<tbl> GROUP BY 1,2,3;

-- Q1b: Interactive UI-grain (derived ISO year + team + product)
SELECT extract(isoyear FROM (ts AT TIME ZONE 'UTC')::date) yr, team, product,
       sum(amount) s, count(*) c, avg(amount) a
FROM bench_tmp.<tbl> GROUP BY 1,2,3;

-- Q2a / Q2b: 30% team WHERE (cubeScope)
... WHERE team IN ('team_0','team_1','team_2') GROUP BY 1,2,3;

-- Q2c / Q2d: 33% (1-year) and 8% (1-quarter) timeFilter WHERE
... WHERE ts >= '2025-01-01 00:00:00+00' AND ts < '2026-01-01 00:00:00+00' GROUP BY 1,2,3;
... WHERE ts >= '2025-01-01 00:00:00+00' AND ts < '2025-04-01 00:00:00+00' GROUP BY 1,2,3;

-- Q3a / Q3b: count(distinct dtext)
SELECT extract(isoyear FROM (ts AT TIME ZONE 'UTC')::date) yr, team, product,
       sum(amount) s, count(*) c, avg(amount) a, count(distinct dtext) d
FROM bench_tmp.<tbl> GROUP BY 1,2,3;

-- Q3c: D6 GROUPING SETS non-additive totals
SELECT extract(isoyear FROM (ts AT TIME ZONE 'UTC')::date) yr, team, product,
       sum(amount) s, count(*) c, avg(amount) a, count(distinct dtext) d
FROM bench_tmp.<tbl> GROUP BY GROUPING SETS ((1,2,3),(1,2),());

-- Planner hygiene & BRIN
CREATE STATISTICS bench_tmp.st_f10m_expr
  ON (extract(isoyear FROM (ts AT TIME ZONE 'UTC')::date)),
     ((ts AT TIME ZONE 'UTC')::date), team, product
  FROM bench_tmp.f10m;
CREATE INDEX idx_f10m_ts_brin ON bench_tmp.f10m USING brin (ts);
ANALYZE bench_tmp.f10m;
```

### A.4 Materialized View (d) vs. D3 Versioned Table (e)

```sql
-- (d) Materialized view (day grain = 2,192,000 rows; repeated at month grain = 72,000 rows)
CREATE MATERIALIZED VIEW bench_tmp.mv_day_10m AS
SELECT (ts AT TIME ZONE 'UTC')::date AS day, team, product,
       sum(amount) AS sum_amount, count(*) AS agg_fact_count
FROM bench_tmp.f10m GROUP BY 1,2,3;
CREATE UNIQUE INDEX mv_day_10m_uq ON bench_tmp.mv_day_10m (day, team, product);
REFRESH MATERIALIZED VIEW bench_tmp.mv_day_10m;
REFRESH MATERIALIZED VIEW CONCURRENTLY bench_tmp.mv_day_10m;

-- (e) D3 versioned plain table + pre-swap total check + atomic registry flip
CREATE TABLE bench_tmp.agg_v2 AS
SELECT (ts AT TIME ZONE 'UTC')::date AS day, team, product,
       sum(amount) AS sum_amount, count(*) AS agg_fact_count
FROM bench_tmp.f10m GROUP BY 1,2,3;
-- Pre-swap total check:
SELECT sum(sum_amount), sum(agg_fact_count), count(*) FROM bench_tmp.agg_v2;
SELECT sum(amount), count(*) FROM bench_tmp.f10m;
-- Atomic registry flip (0.09 ms median):
UPDATE bench_tmp.cube_agg_registry
   SET table_name = 'bench_tmp.agg_v2', built_at = now(), row_count = 2192000
 WHERE cube_id = 'tickets';

-- Cleanup
DROP SCHEMA bench_tmp CASCADE;
```
