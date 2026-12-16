# Research note — OLAP alternatives to Mondrian for the cockpit (2026-12-15)

**Status:** research input, NOT yet part of `cube-engine-spec.md` (candidate for Section 9.2/9.3
and Appendix D once the v1.4 audit run is verified). No code, no commits.

**Question (owner):** do we have better alternatives to Mondrian OLAP that are specifically
suited to our application, given what we reverse-engineered from eazyBI 9.1.1?

**App profile (the fit criteria):** one Next.js/TypeScript app, one container, no front/back
split (CLAUDE.md, binding); optional PostgreSQL (JSON fallback); small internal user base
(a few team leads); data profile "large, needs pre-agg"; existing in-memory OLAP engine with
a byte-parity golden-master contract; every capability over UI + `/api/v1/*` + MCP.

## TL;DR

**No productized OLAP engine fits our constraints better than the plan already in the spec**
(own semantic layer + Postgres ROLAP SQL executor + pre-aggregation + in-memory engine for
small sources). The research (a) provides **2026-dated hard evidence for rejecting
Mondrian-as-engine** (upstream is in maintenance mode with a broken public build and the
Pentaho CE line is dead), (b) names **two concrete pre-agg variants** worth recording
(TimescaleDB continuous aggregates, pg_duckdb), (c) **confirms and sharpens the DuckDB R2**
trigger option with current package/risks, and (d) adds one R1 candidate (Malloy) for the
coding-query-language question.

## Options evaluated

| # | Option | What it is | Verdict | One-line reason |
|---|--------|-----------|---------|-----------------|
| 1 | Mondrian (Hitachi upstream) | The engine eazyBI forks; Java, MDX->SQL | **REJECT** | Maintenance mode, no roadmap, broken public build (auth-gated Maven repo), Pentaho CE dead, 9.3 LTS EOL 2026-07-01 |
| 2 | eazyBI as a running service/sidecar | The proprietary product we RE'd | **REJECT** | Java sidecar breaks one-app/one-container; proprietary license; it is the product being replaced; its own engine base (Mondrian) is in maintenance mode |
| 3 | eMondrian | Community Mondrian fork (Semenkov), XMLA/ADOMD focus | NOT APPLICABLE | Java service; niche = Excel/Power BI XMLA connectivity, not embedded OLAP |
| 4 | Saiku (2026 relaunch) | Modernised Mondrian on **Apache Calcite**; warehouse dialects (DuckDB, ClickHouse, Snowflake, BigQuery, Postgres), auto aggregate-table use, JSON API + MCP; Apache 2.0 + EPL | NOT APPLICABLE (but strategic signal) | Still a Java service (sidecar); young project; **but** it confirms the industry direction: the Mondrian world itself is replacing hand-coded SQL generation with SQL-first planning |
| 5 | Cube.js / Cube Core | Node.js + Rust headless semantic layer; pre-aggregations via Cube Store; REST/GraphQL/SQL APIs | EVALUATED — NOT FITTING | Closest productized alternative; but production posture is multi-process (API + refresh worker + Cube Store cluster, "Cube Store must run as a separate process" per Cube docs), it imposes its own data-model language + query API (conflicts with the existing `CubeQuery` v2, golden masters, report builder), and MCP/embedded-UI features are plan-gated |
| 6 | Wren Engine / WrenAI | Rust (DataFusion) semantic/context engine, MDL (JSON), MCP-native; Python interface (FastAPI server, PyO3) | NOT APPLICABLE | Python service for agent context layers; no pre-aggregation subsystem; note: the "semantic model as version-controlled files in the repo" pattern is the same as our `definition-store` |
| 7 | dbt Semantic Layer / MetricFlow | Python metric layer; MetricFlow Apache 2.0 since 2025-10, OSI-aligned; serving APIs (GraphQL/JDBC) are dbt Cloud proprietary | NOT APPLICABLE | Requires a dbt estate + Python runtime we do not have; self-hosting gives modelling, not serving |
| 8 | Malloy | MIT, TypeScript analytical query language; Publisher (REST + MCP) fully open, no vendor | NOTE FOR R1 | Not an engine; a legitimate alternative candidate for the coding-query-language question (R1: CQL vs raw SQL vs other) — evaluate during R1 |
| 9 | DuckDB in-process (Node) | Embedded columnar engine, `@duckdb/node-api` (Neo) stable 1.4.4; `postgres` extension with query pushdown | **CONFIRMED AS R2** (7.2) | See details below — package is production-real but: Linux arm64/x64 only (matches container), supply-chain incident 2025-09 |
| 10 | pg_duckdb | DuckDB embedded *inside* Postgres (official PG extension) | NOTE (variant B') | Same idea from the PG side; changes the PG image; no benefit for our scale until R2 triggers |
| 11 | TimescaleDB continuous aggregates | PG extension: hypertable + auto-incremental time-bucketed rollups, refresh policies, real-time aggregates | **NOTE (variant B')** | A credible *alternative implementation* of part of the pre-agg subsystem (5.8) — see constraints below; not a general RAG replacement |
| 12 | BI platforms (Metabase, Superset, Lightdash, GoodData, Omni, AtScale) | Standalone dashboards / commercial semantic layers | NOT APPLICABLE | Second application + second URL; violates the one-app rule; AtScale is the commercial MDX/XMLA successor (industry signal only) |
| 13 | OLAP clusters (ClickHouse, Druid, Pinot, Kylin, Trino) | Separate OLAP infrastructure | **REJECT** (already 4.2) | New infrastructure + ops burden; YAGNI at our scale; ClickHouse rejection in spec 4.2 stands |

## Details where the verdict needs evidence

### 1. Mondrian upstream — 2026 state (evidence for spec 9.2 option E)

- `pentaho/mondrian` is in **maintenance mode**: occasional fix commits, no public roadmap,
  not marketed as a standalone product (saiku.bi, "Mondrian OLAP in 2026: State of the
  Engine", 2026-06-08).
- **Build is broken without an authenticated Maven repo** — `pentaho/mondrian` issue #1378
  (2024-06, still open); original author Julian Hyde: "if it can no longer be easily built
  from source then it is effectively no longer open source."
- **Pentaho Community Edition is dead:** last true CE = 9.4 (Nov 2022); 10.2 replaced CE
  with a "Developer Edition" under **BSL 1.1 that prohibits production use**; **Pentaho
  9.3 LTS support ended 2026-07-01**; Pentaho reported sold to LEO Software (Constellation)
  in June 2026, no published roadmap (saiku.bi timeline, 2026-06-08).
- Two active successors exist: **eMondrian** (XMLA niche) and **Saiku 2026** (Calcite-based
  modernisation, vendor claim, Apache 2.0 + EPL). Neither runs inside a Node app.
- Consequence for the spec: the engine we reverse-engineered is built on a code base whose
  stewardship is fracturing; "replace, don't inherit" is now backed by 2026-dated facts,
  not just our one-container constraint.

### 9. DuckDB in Node (R2, spec 7.2) — current facts

- Client: `@duckdb/node-api` (the "Neo" client) — stable **1.4.4**, wraps released DuckDB
  binaries via the C API; supported platforms **Linux arm64/x64** (duckdb.org docs) —
  matches our container target; not usable for local Windows development of the R2 path.
- `postgres` extension: `ATTACH` a running Postgres, **remote query pushdown** for
  translatable statements, parallel table scans (duckdb.org, duckdb/duckdb-postgres README).
- **Supply-chain incident (2025-09):** `duckdb@1.3.3`, `@duckdb/node-api@1.3.3`,
  `@duckdb/node-bindings@1.3.3`, `@duckdb/duckdb-wasm@1.29.2` were published with malware
  (crypto-transaction interference); patched by version re-roll to 1.3.4/1.30.0
  (GHSA-w62p-hx95-gf2c). **If R2 triggers: pin the exact version, verify checksums, keep
  the lockfile; document this in the R2 report.**
- Known issue: `duckdb-postgres` native memory growth on long iterative sessions (issue
  #361, 2025-08, closed) — one instance per process is the supported pattern anyway.

### 11. TimescaleDB continuous aggregates (pre-agg variant B')

- Mechanism: hypertable + `CREATE MATERIALIZED VIEW ... WITH (timescaledb.continuous)`
  requiring a `time_bucket` on the time partition column; **automatic incremental refresh**
  via policy (only changed buckets recomputed); **real-time aggregates** combine
  materialized + recent raw rows (disabled by default since v2.13); JOINs in the rollup
  since v2.10; "finalized" caggs (2.7+) support `DISTINCT`/`FILTER`/`ORDER BY` aggregates
  (timescale.com docs).
- Fit vs our 5.8 pre-agg spec: covers the **time-dimension rollups** (the RAG pattern of
  spec 2.4) with far less code (no stamp invalidation, no match rules — the extension does
  it). Constraints: only immutable functions; no row-level security on the queried
  hypertable (our team scoping currently happens in the app — fine); requires swapping the
  PG image for TimescaleDB (still one container, one DB).
- **Proposed status: DEFER / optional variant** — reopen if the dominant fact profile turns
  out to be purely time-series and 5.8's generality (arbitrary dimension sets, RAG match
  rules) proves overkill for the sources we actually have.

## What this means for the spec (handoff to the v1.4 audit, Section 9)

1. **9.2 option E (Mondrian/eazyBI-as-service):** reject, with the 2026 evidence above
   (maintenance mode + broken build + CE dead/BSL + Java + one-container rule + proprietary
   eazyBI license + we already have the semantic wrapper).
2. **9.2 corroboration:** every active successor in the space is SQL-first (Saiku/Calcite,
   MetricFlow compiling to dialect SQL, pg_duckdb, Cube Store on DataFusion) — the spec's
   2.9/4.2 verdict ("semantic layer over a SQL fact model") matches the industry direction.
3. **7.2 (R2):** add the concrete client (`@duckdb/node-api` 1.4.4, Linux-only), the
   `postgres` extension pushdown fact, and the 2025-09 npm supply-chain pinning requirement.
4. **5.8/9.1:** record TimescaleDB continuous aggregates as variant B' (DEFER, trigger
   defined); record pg_duckdb as the PG-side twin of R2.
5. **7.1 (R1):** add **Malloy** as a named alternative candidate for the coding-query
   language (CQL working hypothesis stands until R1 is done).
6. Optional forward note (no action): **Open Semantic Interchange (OSI)** — the vendor-
   neutral metric standard launched 2025 (Snowflake/Salesforce/dbt Labs et al.; Cube and
   MetricFlow are members). If the CQL model (Phase 3) stays YAML/JSON-ish, OSI alignment
   could be a low-cost portability option later.

## Sources

- saiku.bi — "Mondrian OLAP in 2026: State of the Engine" (2026-06-08, updated); "What
  Happened to Pentaho Community Edition: A Timeline, 2022–2026" (2026-06-08)
- github.com/pentaho/mondrian issue #1378 "Mondrian: Is It Heading Towards Closed-Source?"
  (2024-06, incl. julianhyde comments)
- docs.cube.dev — Architecture; Running in production (pre-aggregations); Cube Core v1.6
  changelog (2025-12-18); github.com/cube-js/cube (Apache 2.0 core)
- hypequery.com "5 Cube.js alternatives" (2026-11-18) and colrows.com "Headless BI Tools
  2026" (2026-08-30) — plan-gating facts (MCP server, embedded UI) (competitor/vendor
  sources, marked as such)
- duckdb.org — Node.js Client (Neo) docs; PostgreSQL extension docs;
  github.com/duckdb/duckdb-node advisory GHSA-w62p-hx95-gf2c (2025-09-09);
  github.com/duckdb/duckdb-postgres issue #361 (2025-08); github.com/duckdb/pg_duckdb
- docs.timescale.com — continuous aggregates (create/about/API, incl. real-time aggregates
  default change in v2.13, JOIN support since v2.10, `timescaledb.finalized`)
- getwren.ai — Wren Engine 2.0 posts (2025-01..2025-04); github.com/Canner/WrenAI
  (wren-engine merged into `core/`, Rust + DataFusion, PyO3/FastAPI, MDL)
- docs.getdbt.com — Semantic Layer architecture (component table: MetricFlow Apache 2.0 vs
  proprietary service layer); getdbt.com "Announcing open source MetricFlow" (2025-10-14);
  VentureBeat "Headless vs. native semantic layer" (2025-12-02, OSI launch)
- upsolve.ai "Semantic Layer Tools: 14 Compared" (2026); pistack.xyz self-hosted headless
  BI comparisons (2026-04/06) — Malloy facts

*Caveats: Saiku and Cube plan-gating details come from vendor/competitor pages and were not
independently verified against the products; they are used only for the "not applicable /
evaluated" verdicts, not for any number in the spec.*
