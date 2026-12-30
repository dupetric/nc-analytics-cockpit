# Analytics Cockpit — Living System & Data Architecture Documentation

> **Lebende Dokumentation (verbindlich):** Dieses Dokument beschreibt den verbindlichen IST-Zustand der Datenverarbeitung, Speicherung, Sicherheit und des Betriebs. Gemäß `CLAUDE.md` wird `docs/ARCHITECTURE.md` **bei jeder technischen Änderung an Datenquellen, Ingestion, ClickHouse, PostgreSQL, Sicherheit, API-Routen, Env-Variablen oder Infrastruktur im selben Commit/PR aktualisiert** (inkl. Eintrag im Änderungsprotokoll am Ende).

---

## 1. System-Topologie & Rollenverteilung

Das Analytics Cockpit folgt dem **OLTP + OLAP Dual-Store-Prinzip** für White-Label-Kundeninstanzen (schlank ohne Redis/Kafka betreibbar):

```mermaid
flowchart LR
  subgraph Client["Browser / API-Clients"]
    UI["Next.js 15 App (Visual Builder, SQL Workbench, Dashboards, Source Data)"]
  end

  subgraph App["Next.js Web-Prozess"]
    API["App Router & API Routes (/api/*)"]
    GS["Grid Seam & OLAP Compiler (exec/clickhouse)"]
    SB["SQL Sandbox Guard & Executor (src/lib/sql/*)"]
  end

  subgraph Worker["Asynchroner Ingestion-Worker (npm run worker)"]
    SCH["Cron / Schedule Evaluator (hourly / daily / cron)"]
    JOB["PostgreSQL SKIP LOCKED Job Processor"]
    SF["SSRF-Safe Streaming Fetcher (src/lib/net/safe-fetch.ts)"]
  end

  subgraph OLTP["PostgreSQL 17 (OLTP · Single Source of Truth)"]
    META["Users, Teams, Sources, Cubes, Source Metadata, Dashboards, Spaces, Folders, Reports, Settings, Audit Logs"]
    QUEUE["sync_jobs & sync_runs (Queue, Retries, Watermarks, Schema-Drift-Audit)"]
  end

  subgraph OLAP["ClickHouse 24.8+ (OLAP · Analyse & SQL-Sandbox)"]
    BRONZE["Bronze: analytics.src_<sourceId> (Streaming Staging + Rohdaten)"]
    SILVER["Silver: analytics.silver_<cubeId> (Typisiert, LowCardinality, Date32, Float64, Partitioned/Sorted)"]
    GOLD["Gold: analytics_sql* (Per-Scope SQL SECURITY DEFINER Views)"]
  end

  UI --> API
  API <--> META
  API --> QUEUE
  API --> GS --> SILVER
  API --> SB --> GOLD
  SCH --> QUEUE
  QUEUE --> JOB --> SF --> BRONZE
  BRONZE -->|"In-ClickHouse Typisierung + EXCHANGE TABLES"| SILVER
  SILVER --> GOLD
  JOB --> QUEUE
```

| Komponente | Rolle | Warum dieses System? |
|---|---|---|
| **Next.js 15 (Node.js)** | UI, Auth/RBAC, API, Grid-Seam-Postprocessing, SQL-Lexical-Guard | Eine Webinstanz mit lokalen Rate-Limits und persistenten Dateien für persönliche Layouts sowie Report- und Snapshot-Kopien. |
| **Ingestion Worker (`scripts/sync-worker.ts`)** | Führt geplante (`hourly`/`daily`/`cron`) und asynchrone Refreshes aus | Keine HTTP-Timeouts, konstante RAM-Nutzung, automatische Backoff-Retries, kein Redis nötig. |
| **PostgreSQL 17** | Transaktionale Metadaten, dynamische Teams, Auth, `sync_jobs`-Queue, `sync_runs`-Historie | ACID-Transaktionen, `SELECT ... FOR UPDATE SKIP LOCKED`, echte Unique-Constraints, konsistentes `pg_dump`. |
| **ClickHouse 24.8+** | Spaltenorientierte Analyse-Engine & SQL-Editor-Sandbox | Sub-Sekunden-Aggregation über Millionen Zeilen, hohe Dashboard-Parallelität, Engine-seitige `readonly = 1 CONST`-Isolation. |

---

## 2. Datenverarbeitung & Ingestion-Pipeline

### 2.1 SSRF- & DNS-Rebinding-Schutz (`src/lib/net/safe-fetch.ts`)
Alle ausgehenden HTTP(S)-Verbindungen (`API`, `CSV`, `Excel`, `Jira`, `OAuth2`, `MCP`) laufen über einen zentralen **Resolve-Verify-Pin**-Client:
- **Protokoll-Allowlist:** Ausschließlich `http:` und `https:`.
- **DNS-Auflösung + IP-Pinning (`node:http` / `node:https` custom `lookup`):** Der Ziel-Hostname wird einmalig aufgelöst, gegen gesperrte Netzbereiche geprüft (`127.0.0.0/8`, `169.254.0.0/16` Cloud-Metadaten, `0.0.0.0/8`, `::1`, `fe80::/10`, `fc00::/7`, Multicast, IPv4-mapped IPv6 sowie in Produktion standardmäßig RFC1918 `10/8`, `172.16/12`, `192.168/16`) und anschließend fest an diese verifizierte IP gebunden (blockiert DNS-Rebinding bei erhaltenem `Host`-Header & TLS-SNI).
- **Manuelle Redirect-Prüfung:** Maximal 3 Hops; jedes Redirect-Ziel durchläuft erneut die vollständige URL → DNS → IP-Prüfung, und bei Cross-Origin-Redirects werden `Authorization`/`Cookie`-Header automatisch entfernt.
- **Enterprise-LAN-Freigaben:** Über `OUTBOUND_ALLOW_HOSTS` (Hostname-Liste) und `OUTBOUND_ALLOW_CIDRS` (z. B. `10.20.0.0/16`) können On-Premise-Kunden gezielt interne Systeme (Jira Server, ERP) freigeben. Cloud-Metadaten (`169.254.169.254`, `169.254.170.2`, `fd00:ec2::254`, `metadata.google.internal`) bleiben **immer** gesperrt.
- **Lokale `public/`-Dateien:** Über `ALLOW_LOCAL_SOURCE_FILES` steuerbar (in `development`/`test` aktiv, in `production` standardmäßig `false`).

### 2.2 Streaming-Ingestion & Limits
- **Chunked Streaming in ClickHouse:** CSV-Uploads (`src/lib/cube/csv-stream.ts` + `saveCsvSourceStream`) und paginierte HTTP-/CSV-Quellen (`onBatch`) werden in Blöcken von `25.000` Zeilen direkt über `createClickHouseStreamWriter` in ClickHouse-Staging-Tabellen geschrieben und atomar per `EXCHANGE TABLES` getauscht – konstante RAM-Nutzung im Node.js-Prozess.
- **Konfigurierbare Limits:** `SOURCE_MAX_PAGES` (Standard `200` im Sync-Modus; `20` für UI-Verbindungstests), `SOURCE_MAX_RESPONSE_BYTES` (Standard `64 MiB` im Sync-Modus; `8 MiB` im Test-Preview), bis zu `5.000.000` CSV-Zeilen bei aktivem ClickHouse (`50.000` Zeilen / `8 MB` im In-Memory-Fallback).
- **MCP-Datenquellen (Hybrid):** Erstlauf/Entdeckung über lesende MCP-Tools (`mcp-fetch.ts`), deterministisches Rezept-Replay bei Folge-Refreshes (`recipe`), dynamische Datumsvorlagen (`{{today}}`, `{{today-30d}}`).

### 2.3 Schema-Drift-Policies & Asynchrone Refreshes
- **Schema-Drift-Schutz (`src/lib/sync/drift.ts`, `config.schemaPolicy` je Datenquelle, UI im Tab „Zeitplan“):**
  - `evolve` *(Standard)*: Neue und entfernte Spalten werden automatisch übernommen.
  - `warn`: Der Refresh läuft weiter, protokolliert jedoch eine strukturierte Warnung über geänderte Spalten im Sync-Verlauf (`sync_runs`).
  - `strict`: Sobald erwartete Spalten fehlen (Breaking Change für Cube-Mappings & SQL-Views), wird die Staging-Tabelle verworfen (`abort()`), HTTP `409` bzw. Status `drift_blocked` protokolliert und die bestehenden Live-Daten bleiben unberührt.
- **Refresh- & Queue-APIs (Admin-only):**
  - `POST /api/data/cubes/[id]/refresh` – synchroner Refresh mit `sync_runs`-Audit, Silver-Vormaterialisierung und Drift-Guard; mit `{ "async": true }` wird stattdessen ein Job in `sync_jobs` eingereiht (HTTP `202`).
  - `GET /api/data/sync-runs` – liefert aktuelle Sync-Läufe (`sync_runs`) und offene Queue-Jobs (`sync_jobs`) für das Panel „Sync-Verlauf & Queue“ auf `/data`.
  - `POST /api/data/sync-jobs` – reiht einzelne Jobs ein (`action: "enqueue"`) oder prüft & startet fällige Zeitpläne (`action: "triggerDue"`).

### 2.4 Direkte externe SQL-Datenbank-Konnektoren (`kind: "db"`, `src/lib/cube/db-fetch.ts`)
Zusätzlich zu HTTP/Datei-Konnektoren und dem internen ClickHouse-SQL-Dataset (`kind: "sql"`) bindet `kind: "db"` externe **PostgreSQL**- und **ClickHouse**-Datenbanken direkt schreibgeschützt an:
- **Lexikalischer SQL-Guard (`validateDbSql`):** Baut auf `validateSqlQuery` auf (ausschließlich einzelne `SELECT`-/`WITH`-Abfragen, kein DDL/DML auch nicht in schreibbaren CTEs, kein `FORMAT`/`SETTINGS`/`INTO OUTFILE`), sperrt zusätzlich PostgreSQL-Gefahrenfunktionen (`pg_sleep*`, `pg_read_file`, `pg_read_binary_file`, `pg_ls_dir`, `pg_stat_file`, `dblink*`, `lo_import`/`lo_export`, `query_to_xml`), sensitive Systemansichten (`pg_stat_activity`, `pg_shadow`, `pg_authid`) sowie `SELECT ... INTO`.
- **DNS-Rebinding-Schutz (`resolveAndPinHost`):** Löst den Ziel-Host einmalig auf, prüft alle zurückgelieferten IPs gegen `checkResolvedIp` (`defaultOutboundPolicy()`) und pinnt die Client-Verbindung fest auf die verifizierte IP (bei TLS unter Beibehaltung von SNI `servername: host` bzw. `Host`-Header). Cloud-Metadaten-Endpunkte bleiben immer gesperrt.
- **Read-Only-Ausführung & Streaming:**
  - **PostgreSQL:** `pg.Client` mit `BEGIN TRANSACTION READ ONLY`, `SET LOCAL statement_timeout`, serverseitigem `DECLARE cockpit_src NO SCROLL CURSOR FOR …` und begrenztem `FETCH` in Batches (max. 500 Zeilen im Test-Preview, max. `SOURCE_MAX_PAGES * 500` bzw. 100.000 im Sync), sauberem `ROLLBACK` im `finally`.
  - **ClickHouse:** `createClickHouseClient(..., { compression: { response: false, request: false } })` (verhindert `enable_http_compression`-Fehler bei `readonly = 1`-Benutzern), `readonly: "1"`, `max_execution_time` und `FORMAT JSONCompact`.

### 2.5 Secret-Schutz für Konnektoren & LLM-Isolation
- **Maskierung am API-/RSC-Boundary (`src/lib/source-secrets.ts`):** `SOURCE_SECRET_MASK` (`"••••••••"`) ersetzt `token`, `password`, `auth.{apiKey,password,clientSecret}`, `db.password` sowie sensitive Header (`Authorization`, `X-API-Key`, `Api-Key`, `X-Auth-Token`, `X-Access-Token`) beim Ausliefern an Browser-Clients und Server-Component-Props (`maskDataSource` / `maskSourceConfig`). Beim `PATCH /api/admin/sources/[id]`, Verbindungstest (`POST /api/admin/sources/test`) und MCP-Tool-Discovery (`POST /api/admin/sources/mcp-tools`) mit optionaler `sourceId` löst `mergeMaskedSourceConfig` maskierte Felder serverseitig gegen den verschlüsselt gespeicherten Zustand auf.
- **Request-isolierte LLM-Verbindungen (`src/lib/llm.ts`):** `getLlm(connection)` cachet OpenAI-Clients nach `baseUrl|apiKey` und erhält `connection` explizit über `AgentOptions` (`ask.ts`, `report/ai/generate.ts`, `report/generate.ts`, `mcp-fetch.ts`) ohne veränderlichen globalen Zustand.

---

## 3. ClickHouse Medallion-Storage (Bronze → Silver → Gold), API v1 & MCP-Parität

### 3.1 Schichtenmodell (`src/lib/cube/clickhouse-store.ts`)
1. **Bronze (`analytics.src_<sourceId>`):**
   - Rohdaten der Quelle (`_row_ord UInt64`, Rohspalten als `String`), atomar per Staging-Tabelle + `EXCHANGE TABLES` ersetzt.
   - Bewahrt 100 % der Rohwerte für Re-Mappings ohne erneuten API-Abruf.
2. **Silver (`analytics.silver_<cubeId>`):**
   - Wird aus Bronze anhand der `CubeDefinition` (`computeSilverSchema` + `ensureClickHouseSilverTable`) **komplett innerhalb von ClickHouse** (`INSERT INTO ... SELECT ...`) typisiert materialisiert und atomar per `EXCHANGE TABLES` getauscht (inkl. persistentem Schema-Stamp im ClickHouse-Tabellen-`COMMENT` über Neustarts hinweg):
     - `team` & Dimensionen → `LowCardinality(String)` (nur wenn nicht zugleich als Datum/Measure gemappt)
     - Eindeutige Datums-Spalten → `Nullable(Date32)` (einmalig beim Materialisieren geparst)
     - Eindeutige numerische Kennzahlen (`sum`/`avg`/`min`/`max`, nicht `distinctCount`) → `Nullable(Float64)`
     - Alle übrigen Spalten bleiben als `String` erhalten; externe ClickHouse-Kundentabellen (`kind === "clickhouse"`) werden direkt ohne Duplikation abgefragt.
     - `PARTITION BY toYear(coalesce(<primary_date>, toDate32('1970-01-01')))` (wenn Datums-Spalte vorhanden; verhindert `TOO_MANY_PARTS` bei mehrjährigen Daten)
     - `ORDER BY (<team?>, <primary_date?>, <primary_dim?>, _row_ord)` mit `SETTINGS allow_nullable_key = 1` für echtes Sparse-Primary-Index-Granule-Pruning
   - Der OLAP-Compiler (`src/lib/cube/exec/clickhouse/compile.ts`) nutzt bei typisierten Silver-Tabellen (`TypedColumnsMap`) die nativen Spaltentypen ohne Laufzeit-String-Parsing; Drill-Through liest weiterhin direkt aus Bronze (`bronzeTarget`) für unveränderte Rohwerte.
3. **Gold (`analytics_sql`, `analytics_sql_admin`, `analytics_sql_scope_<teams>`):**
   - Kuratierte `SQL SECURITY DEFINER`-Views für den SQL-Editor (`src/lib/sql/sandbox.ts`), die direkt auf die schnellen Silver-Tabellen (mit Bronze-Fallback) verweisen.

### 3.2 SQL-Editor Sandbox & BetrVG-Isolation
- **Profile & Quotas:** `cockpit_sql_profile` (`readonly = 1 CONST`, `allow_ddl = 0 CONST`, `max_execution_time = 15 CONST`, `max_memory_usage = 1 GiB CONST`, `max_rows_to_read = 50M CONST`, `max_result_rows = 5001` mit `result_overflow_mode = 'break'`, `max_concurrent_queries_for_user = 4 CONST`) + `cockpit_sql_quota` (`300 Queries/h`).
- **Per-Scope-Datenbanken:** Mitarbeiter ohne Personenrecht nutzen `cockpit_sql_readonly` → `analytics_sql` (keine Personen-Views/Spalten); Teamleads nutzen `cockpit_sql_scope_<teams>` → `analytics_sql_scope_<teams>` (Personen-Views enthalten unveränderliches `WHERE lowerUTF8(team) IN (...)`); Admins nutzen `cockpit_sql_admin_ro` → `analytics_sql_admin`.
- **Verbindliche Regel:** Keine `CHANGEABLE_IN_READONLY`-Settings für Sicherheitsgrenzen; alle `<QuerySql sqlB64="..." />`-Widgets werden bei jedem Aufruf serverseitig mit den Rechten des jeweiligen Betrachters ausgeführt.

### 3.3 Drei-Wege-Cube-Parität (UI, OpenAPI `/api/v1/cubes*`, MCP `/mcp`)
- **Gemeinsamer Read-Only-Service (`src/lib/api/cubes.ts`):** `listCubesForApi`, `getCubeMetadataForApi` und `queryCubeForApi` prüfen in jedem Einstiegspunkt `assertTokenScope(ctx, "cubes")` (`TOKEN_SCOPE_GROUPS` in `src/lib/api/scope-groups.ts`), validieren Anfragen über `cubeQueryAnySchema`, delegieren an `runCubeForViewer(ctx.user, ...)` und übersetzen `E_SCOPE` (z. B. `perPerson`-Cube für reguläre Mitarbeiter) in HTTP `403` bzw. unbekannte Cubes in `404`.
- **REST-Endpunkte (`/api/v1`):** `GET /api/v1/cubes` (einheitlicher Mapper inkl. `perPerson`-Flag), `GET /api/v1/cubes/[cubeId]/metadata`, `POST /api/v1/cubes/query`.
- **MCP-Server (`src/lib/mcp/index.ts`):** `list_cubes`, `get_cube_metadata` und `query_cube` (strikt LOW-Risk, read-only, team-scoped, aggregiert — ohne Drillthrough, Schreiboperationen oder LLM-Aufrufe).
- **White-Label OpenAPI/Docs (`src/lib/api/spec.ts`, `/api/v1/openapi.json`, `/api/v1/docs`):** `buildOpenApiSpec(brandName)` und Swagger UI verwenden dynamisch `loadBrand().name`.

### 3.4 Interaktive Dashboards, Globale Dashboard-Filter & i18n-Parität (`DashboardBoard`, `DashboardFilterBar`, `TileGrid`)
- `DashboardBoard.tsx` ergänzt eine manuelle Aktualisieren-Schaltfläche (`router.refresh()` mit Ladefeedback) und einen in `de-DE` / `Europe/Berlin` formatierten `lastUpdated`-Zeitstempel, der beim Eintreffen aktualisierter `tiles`-Props synchronisiert wird.
- **Globale Dashboard-Filter (`src/lib/dashboard/filters.ts`, `DashboardFilterBar.tsx`, `tiles.ts`):**
  - URL-synchronisierte Filterleiste oberhalb des Kachelrasters (`?period=<RelativeTimeId>&from=YYYY-MM-DD&to=YYYY-MM-DD&team=<teamKey>`) mit allen 14 relativen Zeit-Presets (inkl. Mehrjahres-Presets `last_24_months`, `last_3_years`, `last_5_years`, `ytd`, `prev_year_ytd`), benutzerdefiniertem Datumsbereich, dynamischen Teams (aus PostgreSQL `teams` oder Session), aktivem Kachel-Zähler (`X/Y Kacheln`), Link-Kopierfunktion, Druck-Zusammenfassung sowie optionalen Dashboard-Standardfiltern im Bearbeitungsmodus (`dashboard.filters`).
  - `applyDashboardFiltersToQuery` überschreibt serverseitig ausschließlich kompatible Cube-Kacheln nicht-destruktiv (gespeicherte Reports bleiben unverändert; `<QuerySql />` und `@widget`-Kacheln werden nicht manipuliert), erhält ClickHouse-Phase-2-Zeitvergleiche (`shift`/`yearAgo` über `shift:base`) und umgeht niemals `cubeScope`.
- `TileGrid.tsx` ergänzt im Ansichtsmodus für Nicht-Widget-Kacheln (`!tile.report.startsWith("@")`) einen CSV-Export pro Kachel (strikt nur bei vorhandenem `tile.result`, unter Wiederverwendung von `resultCsv` / `downloadCsv` mit Excel-Formelinjektionsschutz) sowie einen direkten Link zum zugrundeliegenden Report (`/reports/<slug>`).
- **Executive Brief & White-Label-Export (`src/lib/export/{brief,brand-assets}.ts`, `/api/{dashboards,reports}/[slug]/brief`):**
  - Erzeugt eigenständige, skriptfreie White-Label-Executive-Briefs als HTML (mit eingebettetem Markenlogo aus `public/` bis 128 KiB, Markenfarben aus `loadTheme`, auflösungsunabhängigen Inline-Vektor-SVG-Diagrammen für `bar`/`line`/`area`/`pie`/`kpi`, vollständigen Datentabellen, aktivem Global-Filter-Banner, `de`/`en`-Lokalisierung und strikter CSP `default-src 'none'; style-src 'unsafe-inline'; img-src data:`), durchgesetzt mit Space-RBAC, `loadViewReport` und `cubeScope`.
  - Ergänzt Druck-/PDF-Stylesheet (`@media print` in `globals.css`) sowie direkte **Executive Brief**- und **PDF / Drucken**-Aktionen auf Dashboards (`DashboardBoard.tsx`) und Reports (`/reports/[slug]`).
  - Wertet geplante SMTP-Digests und Schwellwert-Alarme (`src/lib/alerts/deliver.ts`) auf RFC-2046-`multipart/alternative` (Klartext + Marken-HTML über `renderAlertEmailHtml`) auf.
- Vollständige Schlüssel-Symmetrie zwischen `messages/de.json` und `messages/en.json` inkl. weißlabel-neutralem `settings.about.text`.

### 3.5 ClickHouse OLAP Phase 2 — Langfristige Zeitvergleiche, Kontextfunktionen & Berechnete Mitglieder
Der ClickHouse-OLAP-Compiler (`src/lib/cube/exec/clickhouse/{plan,compile,render,execute,grid-reader}.ts`) deckt den gesamten v2-Formel- und Mitgliedsumfang direkt auf ClickHouse (ohne In-Memory-Fallback) mit voller Parität zur Memory-Referenzengine ab:
- **Langfristige Zeitvergleiche über mehrere Jahre (bis 10 Jahre auf Tagesebene):**
  - `MAX_SHIFT_OFFSET = 3660` (10 Jahre bei `Tag`-Granularität, beliebige Mehrjahres-Offsets `-1Y`, `-2Y`, `-5Y`, `-18M`, `-730d`) und `MAX_MOVING_AVG_WINDOW = 366` (rollierende Durchschnitte bis 1 volles Jahr) in `src/lib/cube/expr.ts`.
  - 5 neue mehrjährige relative Zeit-Presets in `src/lib/cube/time.ts`: `last_24_months`, `last_3_years`, `last_5_years`, `ytd` (Year to date), `prev_year_ytd` (Vorjahr YTD) — insgesamt 14 relative Zeit-Presets.
  - **Partition-geprunte Hilfsabfrage (`shift:base`):** Sobald eine Abfrage einen `timeFilter` oder Zeit-Mitgliedsfilter mit `shift(...)`, `prevPeriod(...)`, `monthAgo*` oder `yearAgo*` kombiniert (z. B. sichtbares Chart „2026“ im Vergleich zu Vorjahr „2025“ oder „-5 Jahre“), berechnet `expandDateBoundsForShifts` automatisch das minimal benötigte historische Zeitfenster (inkl. 7-Tage-Puffer für ISO-Wochen-/Schaltjahr-Grenzen) und lädt die Vergleichsbasis parallel aus den `toYear(...)`-partitionierten Silver-Tabellen.
- **Vollständige Out-of-Grid-Kontextfunktionen, `calculatedMembers` & mehrstufige Baum-Expansion (`+`-Drill):**
  - Zwei-Pass-AST-Analyse kompiliert deduplizierte parallele `AuxQuerySpec`s (`Promise.all`, Hard-Cap `MAX_AUX_QUERIES = 32`) für `shift`, `parent(expr, Dim)` (Zeit-Hierarchie `Tag→Monat→Quartal→Jahr` & `Tag→IsoWoche→IsoJahr`, mehrstufige Dimensionen, `ALL`-Rollups), `tuple(expr, Dim=...)`, verschachtelte Kombinationen wie `tuple(shift(...), ...)`, `cumulative` (memoisiert `O(R)`), `movingAvg` sowie aggregierte (`members: [...]`) und formelbasierte (`expr: "..."`) `calculatedMembers` auf Zeilen, Spalten und Seitenfiltern (inkl. exakter Total-Deduplizierung überlappender Aggregat-Mitglieder).
  - **Mehrstufige Baum-Expansion (`CompiledTreeSpec`):** Gemischte Aufklapp-Tiefen über `spec.expanded`, `spec.expandAll` und `spec.hiddenParents` (z. B. `All Time → 2025 (zugeklappt), 2026 (aufgeklappt) → Q1 2026 (aufgeklappt) → Jan/Feb/Mär 2026`) werden direkt in ClickHouse abgefragt, im `GridReader` kanonisch als Baum mit exakten `depths`/`paths`/`expandable`/`expanded`-Metadaten aufgebaut (inkl. exakter `distinctCount`-Hilfsabfragen je Eltern-Ebene) und in den Summen ohne Doppelzählung über die feinsten Blatt-Schlüssel dedupliziert.
  - **Fehler-Statuscodes:** `/api/cubes/query`, `/api/cubes/[cubeId]/members` und `/api/cubes/drillthrough` mappen `CubeErrorCode` via `cubeErrorHttpStatus` sauber auf HTTP `503` (`E_SOURCE_UNAVAILABLE`), `403` (`E_SCOPE`), `504` (`E_SQL_TIMEOUT`) bzw. `400`.
  - **Sicherheitsinvariante (`TaggedWhereClause`):** Unveränderliche Cube-Filter (`def.rowFilter`) und der verpflichtende `cubeScope`-Team-Filter (`dim: null`) werden **jeder** Haupt- und Hilfsabfrage vorangestellt — selbst `tuple(eingang, Team=ALL)` kann niemals unautorisierte Teams lesen.
- **UI-Schnellvorlagen (`FormulaDialog.tsx`):** Eine neue Sektion **Time comparisons** bietet 7 Ein-Klick-Vorlagen (`Year ago (-1Y)`, `YoY %`, `2 years ago`, `5 years ago`, `Cumulative`, `Rolling 12`, `% of parent`) für schnelle mehrjährige Auswertungen im Report Builder.

---

## 4. PostgreSQL Single Source of Truth & Job-Queue

Migration `migrations/0006_production_pipeline.sql` ergänzt das bestehende Schema (`0001`–`0005`) um:
- **Metadaten-Tabellen (mit JSON-Fallback wenn `DATABASE_URL` fehlt):**
  - `cube_definitions` (Cube-Mappings & berechnete Kennzahlen)
  - `source_tables` (Quelltabellen-Metadaten, ClickHouse-Target, verschlüsselte Verbindung)
  - `dashboards` & `dashboard_spaces`
  - `report_folders`
- **Asynchrone Sync-Steuerung (`src/lib/sync/queue.ts`, `runner.ts`, `cron.ts`, `drift.ts`):**
  - `sync_jobs` (Queue mit `status`: `queued | running | succeeded | failed | dead`, `attempts`, `max_attempts`, `run_after`, `locked_by`, `locked_at`, `trigger_kind`: `schedule | manual | api`; ohne `DATABASE_URL` nahtloser JSON-Fallback in `data/data-model/sync-jobs.json`)
  - `sync_runs` (vollständige Laufhistorie mit `duration_ms`, `rows_loaded`, `columns_added`, `columns_removed`, `drift_policy`, `extraction_mode`, `status`: `running | succeeded | failed | drift_blocked`, `error_message`, `triggered_by`; ohne `DATABASE_URL` Ringpuffer in `data/sync-runs.json`)
- **Dynamische Teams (`teams`-Tabelle aus `0003`):**
  - `src/lib/teams.ts` (`TEAM_KEY_RE`, `isDynamicTeamKey`, `teamDisplayLabel`), `src/lib/report/editor/store.ts` und Report-Views unterstützen dynamische Team-Keys (`^[a-z0-9][a-z0-9_-]{0,63}$`) zusätzlich zu den vorinstallierten Standard-Teams (`basic`, `technical`).

Migration `0007_report_team_keys.sql` gleicht den CHECK auf `reports.team` an die dynamischen Team-Keys des Editors an. Bestehende Anmelderegeln für Basic/Technical bleiben bestehen. Die Report-Definition bewahrt `ownerSub` auch ohne passenden lokalen Benutzer. Der Fremdschlüssel `owner_sub` verweist nur auf vorhandene Konten. Migration 0003 konvertiert bei noch ausstehenden Upgrades die Altrolle vor der neuen Constraint-Prüfung. Jede Migration läuft auf einer festen PostgreSQL-Verbindung.

Migration `0008_audit_logs.sql` ergänzt die **19. Anwendungstabelle** `audit_logs` (`actor_sub`, `actor_name`, `action`, `target_type`, `target_id`, `outcome`, `meta` jsonb) samt Indizes auf `created_at` und `(action, created_at)`:
- **Governance & BetrVG §87(1) Nr. 6:** `src/lib/audit.ts` (`recordAudit`, `listAuditLogs`, `auditLogsToCsv`, `redactAuditMeta`) protokolliert ausschließlich administrative Änderungen, Anmeldungen und Sicherheitsereignisse (Login/Denied, Benutzer-/Team-/Token-CRUD, Passwort-Resets, Brand-/Design-/Theme-/AI-Einstellungen, Datenquellen-CRUD) — niemals Mitarbeiter-Leistungsauswertungen.
- **Ausfallsicherheit & Secret-Redaktion:** `recordAudit` wirft niemals Exceptions, erzwingt ein nicht-leeres `actor_sub` (Fallback `"anonymous"`), entfernt rekursiv Secret-Felder (`password`, `token`, `secret`, `apiKey`, `authorization`, `cookie`) und nutzt ohne `DATABASE_URL` einen atomaren Ringpuffer unter `SETTINGS_DIR/audit.json` (max. 500 Einträge).
- **Admin-API & UI:** `GET /api/admin/audit` (admin-only, `?action=&limit=&format=json|csv`, `limit` 1–500, Standard 100) und Einstellungen → **Audit-Protokoll** (`AuditSection.tsx`, Section `audit` in `registry.ts`).

Migration `0009_home_and_space_access.sql` ergänzt die **20. Anwendungstabelle** `user_home_layouts` (`sub_hash TEXT PRIMARY KEY`, `payload JSONB`, `updated_at TIMESTAMPTZ`) sowie die Spalte `dashboard_spaces.roles` (`JSONB NOT NULL DEFAULT '[]'`):
- **Zustandslose persönliche Startseiten (`src/lib/dashboard/home.ts`):** Speichert persönliche Startseiten-Layouts im PostgreSQL-Modus direkt in `user_home_layouts` (statt ausschließlich in `DASHBOARDS_DIR/home/<hash>.json`), inkl. V2-Backup/Restore und `db:import-project`.
- **RBAC auf Dashboard-Spaces (`src/lib/dashboard/spaces.ts`):** Analog zu `report_folders` können Dashboard-Spaces optionale Zugriffsrollen (`roles: Role[]`) tragen (`spaceOpenFor`), durchgesetzt in `/dashboards`, `/dashboards/[slug]`, `/api/dashboards*` und `/api/dashboard-spaces*` samt Rollen-Dialog im `DashboardBrowser`.
- **Sparsames Sync-History-Polling (`SyncHistoryPanel.tsx`):** Periodisches 3s-Polling läuft ausschließlich, solange Jobs aktiv (`queued`/`running`) sind; im Leerlauf erfolgt Aktualisierung nur über `cockpit:sync`-Events, manuellen Refresh oder Tab-Fokus (≥ 60 s).

Migration `0010_alerts.sql` ergänzt die Anwendungstabellen **#21 `alert_rules`** und **#22 `alert_deliveries`** (`ON DELETE CASCADE` / `ON DELETE SET NULL`) für **Geplante Report-Digests & Schwellwert-Alarme** (`src/lib/alerts/{types,evaluate,store,deliver,runner}.ts`):
- **Regeltypen & Auswertung:** Zeitgesteuerte Report-Digests (`kind: "digest"`) und KPI-Schwellwert-Alarme (`kind: "threshold"` mit `total`/`latest`/`max`/`min`, Operatoren `>`/`>=`/`<`/`<=`/`=` und Anti-Spam-Cooldown in Minuten) über `src/lib/sync/cron.ts` (`hourly`, `daily`, 5-Felder-`cron` in UTC), ausgeführt auf jedem Tick des Hintergrund-Workers (`scripts/sync-worker.ts` → `runDueAlerts`).
- **Zustellkanäle & Security (Zero-Dep):**
  - **Webhooks (Slack Block Kit, MS Teams MessageCard, Generisches JSON):** Ausschließlich über SSRF-gehärtetes `safeFetch` (`maxRedirects: 0`, 10s Timeout, DNS-Pinning & Cloud-Metadata-Block); Webhook-URLs und optionale `Authorization`-Header werden mit AES-256-GCM (`encryptSecret`) verschlüsselt gespeichert und in API-Antworten maskiert (`maskAlertRule`).
  - **E-Mail (nativer SMTP/SMTPS/STARTTLS-Client):** Optionale Zustellung über `SMTP_*`-Umgebungsvariablen (`node:net`/`node:tls`, `AUTH PLAIN`, UTF-8-Base64-Betreff, RFC-5321-Dot-Stuffing, strikter CR/LF-Header-Injektionsschutz) ohne zusätzliche npm-Abhängigkeiten.
- **BetrVG- & Zugriffs-Invariante:** `validateAlertReportTarget` und `SYSTEM_NON_PERSONAL_VIEWER` (`role: "employee"`, `teams: []`) sperren personenbezogene Cubes (`perPerson === true`), Entwürfe, private Reports und rollenbeschränkte Ordner strikt gegen automatischen Versand.
- **Dual-Store, Admin-API & UI:** PostgreSQL (`alert_rules`/`alert_deliveries`) oder atomarer JSON-Fallback (`DATA_MODEL_DIR/alerts-{rules,deliveries}.json`) inkl. V2-Backup/Restore und `db:import-project`; Admin-Endpunkte `/api/admin/alerts`, `/api/admin/alerts/[id]` und `/api/admin/alerts/[id]/run` (mit `recordAudit`) sowie Einstellungen → **Digests & Alarme** (`AlertsSection.tsx`, Section `alerts`, Legacy-Aliases `notifications`/`automations`).

### 4.2 Dateispeicher-Parität für White-Label- & Instanz-Einstellungen (`SETTINGS_DIR`)
Neben `SETTINGS_DIR/design.json` verwenden auch `brand.ts` (`brand.json`), `theme-config.ts` (`theme.json`), `ai-config.ts` (`ai.json`, mit verschlüsselten API-Keys) und `audit.ts` (`audit.json`) atomare JSON-Dateien (`writeFileAtomic`), sobald keine `DATABASE_URL` konfiguriert ist. `Brand` (`src/lib/brand.ts`) unterstützt neben Name, Beschreibung und Logo optional `favicon`, `supportEmail`, `supportUrl`, `imprintUrl`, `privacyUrl` und `copyright` (gerendert in `RootLayout`, `/login`, `/denied` und `AboutSection`).

**Wechsel von JSON auf PostgreSQL** nach [Betriebsanleitung](RECOVERY.md). `npm run db:migrate` legt das Schema an. `npm run db:import-project` liest direkt aus den Dateispeichern (inkl. `SETTINGS_DIR/{design,brand,theme,ai,audit}.json` und `DASHBOARDS_DIR/home/*.json` → `user_home_layouts`), prüft die Daten in einer Transaktion und rollt standardmäßig zurück. `-- --confirm` übernimmt sie dauerhaft. Konflikte brechen den Import ab. Die Dateien bleiben erhalten.

### 4.1 Worker-Betrieb (`npm run worker`) & Self-Hosting-Ops
- **Health & Readiness (`/api/health`):** Liveness-Probe unter `/api/health?probe=live` liefert immer HTTP `200`, sobald der Node-Prozess lebt; der Standard-Readiness-Check prüft PostgreSQL und ClickHouse (ohne den gemeinsamen `pg.Pool` zu schließen) und liefert HTTP `200` bei `ok: true` bzw. HTTP `503` bei ausgefallenen Abhängigkeiten.
- **Container & Produktion (`Dockerfile`, `docker-compose.prod.yml`, `npm run preflight`):** Das `worker`-Stage enthält `migrations/` für `db:migrate` und `preflight`; das `run`-Stage legt alle `/app/data/{reports,report-definitions,data-model,dashboards,settings,data-sources}`-Verzeichnisse und Standardpfade an. `docker-compose.prod.yml` orchestriert `db`, `clickhouse` (inkl. `sql-sandbox.xml` und `production.xml`), `migrate` (`preflight && db:migrate`), `app` und `worker` mit identischen Schlüsseln und gemeinsamem `/app/data`-Volume. `npm run preflight` validiert Konfiguration, Produktions-Sicherheitsregeln (`AUTH_MODE`, `SESSION_SECRET`, `APP_URL`, `SECRETS_ENCRYPTION_KEY`), beschreibbare Datenverzeichnisse und optionale DB-/ClickHouse-Konnektivität ohne Ausgabe von Secrets.
- Läuft als eigenständiger Prozess (`scripts/sync-worker.ts`, Flag `--once` für CronJobs/CI oder Daemon-Modus mit `SYNC_WORKER_INTERVAL_MS`).
- **Scheduler-Loop:** Prüft alle aktiven Datenquellen mit `schedule.mode` (`hourly`, `daily`, 5-Felder-`cron`) über `src/lib/sync/cron.ts` und stellt fällige Jobs idempotent in `sync_jobs` ein (Deduplizierung gegen laufende/wartende Jobs).
- **Worker-Loop:** Claimt Jobs atomar via `SELECT ... FOR UPDATE SKIP LOCKED`, führt Streaming-Import + Schema-Drift-Prüfung + Bronze→Silver-Vormaterialisierung aus, schreibt `sync_runs` und wiederholt fehlgeschlagene Jobs mit exponentiellem Backoff (`60s * 2^(attempts-1)`). Drift-Blocks (`strict`) werden nicht sinnlos wiederholt.
- Der Worker erneuert seine Sperre alle 60 Sekunden. Nach 15 Minuten ohne Lebenszeichen kann der nächste Worker den Auftrag übernehmen. Bei ausgeschöpften Versuchen endet er mit `dead`. Nur der aktuelle Worker mit passender Versuchsnummer darf abschließen.
- PostgreSQL serialisiert das Einreihen pro Quelle über einen Transaktions-Lock und speichert Abschluss und Verlauf in einer Transaktion. Lokal schützt eine gemeinsame Dateisperre die JSON-Dateien unter `DATA_MODEL_DIR`. Die beiden Dateiänderungen sind bei Absturz nicht gemeinsam atomar. Auch PostgreSQL und ClickHouse bilden keine gemeinsame Transaktion. Nach einem Absturz kann die Extraktion erneut laufen.
- Die Import-Schaltflächen senden als Admin `POST /api/data/cubes/{id}/refresh` mit `{"async":true}`. HTTP 202 liefert `jobId` und `deduplicated`. Ohne diese Option bleibt der synchrone Aufruf möglich. Bei bereits belegter Quelle oder Übernahme durch den Worker kommt auch dann HTTP 202. Der Status steht unter `GET /api/data/sync-runs?jobId=…`. Mit zusätzlicher `cubeId` erhält der Editor nach Erfolg die aktuelle Vorschau der zugehörigen Quelle. Ein Seitenwechsel beendet nur die Anzeige.
- Spätere Seiten dürfen zusätzliche Spalten in der Staging-Tabelle anlegen. Erst das Gesamtschema entscheidet über die Freigabe. Scheitert Silver nach Veröffentlichung von Bronze, zeigt der Verlauf den Fehler mit geladener Zeilenzahl. Vor einem manuellen Neustart die Zuordnungen prüfen.
- Web und Worker benötigen dieselben Datenbanken, Schlüssel und Dateiverzeichnisse. SIGTERM beendet den Daemon nach dem laufenden Auftrag. `--once` verarbeitet alle aktuell fälligen Jobs ohne auf spätere Wiederholungen zu warten. Die Tests in `scripts/worker-check.ts` laufen über `recovery:check` und `recovery:integration`.

---

## 5. ClickHouse Operations, Hardening & Backup

### 5.1 Produktions-Konfiguration (`docker/clickhouse/config.d/`)
- `sql-sandbox.xml`: `<remote_url_allow_hosts/>` (blockiert unautorisierte Outbound-URL-Zugriffe aus ClickHouse).
- `production.xml`:
  - `max_server_memory_usage_to_ram_ratio = 0.75` (schützt Host vor OOM-Kills)
  - `max_bytes_before_external_group_by = 536870912` (512 MiB Spill-to-Disk) & `max_bytes_before_external_sort = 536870912`
  - `<query_cache>` (`max_size_in_bytes = 536870912`, `max_entries = 10000`)
  - **14-Tage-TTL auf alle ClickHouse-Systemlogs** (`query_log`, `query_thread_log`, `metric_log`, `asynchronous_metric_log`) und Deaktivierung von `trace_log` / `opentelemetry_span_log` → verhindert volllaufende Kunden-Festplatten.

### 5.2 Backup und Restore (Bundle V2)

Vor dem Start alle Schreiber anhalten. Die [Betriebsanleitung](RECOVERY.md) beschreibt Voraussetzungen, Grenzen und Wiederanlauf. Die Werkzeuge benötigen einen vollständigen Checkout. Sie gehören nicht zum Standalone-Web-Image.

1. `npm run backup -- create [--out <neues-Verzeichnis>]` kopiert die konfigurierten JSON-Stores einschließlich Dateizeilen, Reports, Ordnern, Spaces, Startseiten, Snapshots, Einstellungen (`SETTINGS_DIR/*.json`), Alert-Regeln/Zustellungen und Queue. Im PostgreSQL-Modus exportiert es zusätzlich alle 22 Anwendungstabellen (inkl. `user_home_layouts`, `alert_rules` und `alert_deliveries`) als Gzip-JSONL mit Sequenzständen in einer Repeatable-Read-Transaktion. Verwaltete Bronze-Tabellen werden aus gespeicherten Quellverweisen ermittelt und in Zeilenreihenfolge gestreamt. Fehlende Tabellen oder unpassende Zeilenzahlen führen zum Abbruch.
2. `npm run backup -- verify <dir>` prüft das Manifest, die SHA-256-Prüfsummen, den Schlüsselprüfwert und die Zeilenströme. Das Bundle selbst ist unverschlüsselt und muss vertraulich gelagert werden. Die Schlüssel und die Git-Version separat sichern.
3. `npm run backup -- restore <dir> --confirm` erwartet leere Ziele im gleichen Modus, bei PostgreSQL das frisch migrierte Schema mit Seed-Teams. Die CLI prüft den zurückgelesenen Inhalt. PostgreSQL rollt Fehler zurück. Bereits geschriebene Dateien oder Bronze-Tabellen können verbleiben. Dann eine frische Zielinstanz verwenden. Externe Kundentabellen separat sichern. Silver und SQL-Views werden bei Bedarf neu aufgebaut.

V1 ist ein unvollständiges Exportformat. Die neue CLI verweigert dessen Restore. Bei vorhandenen Originaldaten zuerst eine V2-Sicherung erzeugen.

### 5.3 Neue Umgebungsvariablen (`src/lib/config.ts` & `.env.example`)
| Variable | Default | Zweck |
|---|---|---|
| `OUTBOUND_ALLOW_HOSTS` | *(leer)* | Kommagetrennte interne Hostnamen, die Konnektoren trotz Private-IP-Block ansprechen dürfen. |
| `OUTBOUND_ALLOW_CIDRS` | *(leer)* | Kommagetrennte CIDR-Blöcke (z. B. `10.20.0.0/16`) für interne Firmen-APIs/Jira. |
| `ALLOW_LOCAL_SOURCE_FILES` | `true` in dev, `false` in prod | Erlaubt/verbietet das Lesen lokaler Dateien unter `public/` als Datenquelle. |
| `SOURCE_MAX_PAGES` | `200` | Maximale Seitenanzahl pro API-/Jira-Sync-Lauf. |
| `SOURCE_MAX_RESPONSE_BYTES` | `67108864` (64 MB) | Maximale Gesamtgröße pro API-/Jira-Sync-Lauf. |
| `SYNC_WORKER_INTERVAL_MS` | `10000` | Polling-Intervall des Ingestion-Workers in Millisekunden. |
| `BRAND_FAVICON` | *(leer)* | Optionaler lokaler Favicon-Pfad unter `/public` (beginnend mit `/`). |
| `BRAND_SUPPORT_EMAIL` | *(leer)* | Optionale Support-E-Mail-Adresse für Login-, Zugriffs- und Info-Seiten. |
| `BRAND_SUPPORT_URL` | *(leer)* | Optionale Support-Portal-URL (`http://` / `https://`). |
| `BRAND_IMPRINT_URL` | *(leer)* | Optionale Impressum-URL (`http://` / `https://`). |
| `BRAND_PRIVACY_URL` | *(leer)* | Optionale Datenschutz-URL (`http://` / `https://`). |
| `BRAND_COPYRIGHT` | *(leer)* | Optionaler Copyright-Hinweis (max. 160 Zeichen). |
| `SMTP_HOST` | *(leer)* | Optionaler SMTP-Server für E-Mail-Digests und Schwellwert-Alarme. |
| `SMTP_PORT` | `587` | SMTP-Port (`587` STARTTLS, `465` mit `SMTP_SECURE=true`). |
| `SMTP_USER` / `SMTP_PASSWORD` | *(leer)* | Optionale SMTP-Zugangsdaten (`AUTH PLAIN`). |
| `SMTP_FROM` | *(leer)* | Absenderadresse für E-Mail-Benachrichtigungen (z. B. `Analytics Cockpit <noreply@example.com>`). |
| `SMTP_SECURE` | `false` | Aktiviert implizites TLS (SMTPS, z. B. Port `465`). |

---

## 6. Verifikations-Suiten

| Befehl | Prüfumfang |
|---|---|
| `npm run typecheck` & `npm run lint` | TypeScript Strict + ESLint |
| `npm run db:smoke` | Alle elf SQL-Dateien (`0001`–`0010`, 22 Anwendungstabellen inkl. `audit_logs`, `user_home_layouts`, `alert_rules` & `alert_deliveries`) mit eingebettetem PostgreSQL (PGlite) |
| `npm run recovery:check` | JSON-Restore (inkl. `SETTINGS_DIR/{design,brand,theme,ai,audit}.json`), Auswertung einer Dashboard-Kachel, Eigentümer- und Ordnerrechte, Prüfsummen und Überschreibschutz |
| `npm run recovery:integration` | PostgreSQL 17 und ClickHouse 24.8, Rollen-Upgrade, Probelauf, Konflikt-Rollback, idempotenter Import, Restore und Inhaltsvergleich |
| `npm run pipeline:check` | SSRF/DNS-Pinning, Streaming-CSV, Bronze→Silver-Materialisierung, Cron-Evaluation, Schema-Drift-Policies, 0006 mit pg-mem und JSON-Wiederherstellung |
| `npm run sql:check` | ClickHouse 24.8 SQL-Sandbox, BetrVG-Isolation, 10 direkte Engine-Angriffe, View-SQL-Fork |
| `npm run golden:check` | 1.590 OLAP-Golden-Master-Abfragen |
| `npm run builder2:check` | 101 Report-Builder-v2- & i18n-Paritätsprüfungen |
| `npm run mcp:source:check` & `npm run sources:check` | Alle 5 nicht-TiDi-Konnektoren (API, CSV, Excel `.xlsx`, Jira, MCP) |
| `npm run audit-fixes:check` | `/api/health` Pool-Erhalt & `503`/`?probe=live`, Secret-Maskierung & `db.password`-Merge, LLM-Connection-Isolation, dynamische Team-Keys in Report-APIs |
| `npm run whitelabel:check` | Atomarer Dateispeicher für `brand`/`theme`/`ai`, erweiterte `Brand`-Validierung, dynamisches `brand.name` in OpenAPI/Swagger/Prompts |
| `npm run preflight:check` | Produktions-Preflight-Checks (`AUTH_MODE`, `SESSION_SECRET`, `APP_URL`, schreibbare Verzeichnisse, Secret-Redaktion) |
| `npm run db-sources:check` | Direct External SQL DB Connector (`kind: "db"`): SSRF-/DNS-Pinning, `validateDbSql`, PG Read-Only-Cursor (PGlite) & ClickHouse `readonly = 1` + `db.password`-Maskierung |
| `npm run api-cubes:check` | Drei-Wege-Cube-Parität (`/api/v1/cubes*`, MCP `list_cubes`/`get_cube_metadata`/`query_cube`, `"cubes"`-Scope, `E_SCOPE` → `403`) & `audit_logs` (PGlite + Ringpuffer + Secret-Redaktion) |
| `npm run parity:check` | Grid-Seam- & ClickHouse-Compiler-Parität (12 Seam-Vektoren, Routing, Error-Taxonomie, SQL-Injection-Fuzzing, Phase-2-`cubeScope`-Isolation & optional Live-ClickHouse) |
| `npm run phase2:check` | ClickHouse OLAP Phase 2: 6-Jahres-Zeitvergleiche (`-1M`, `-1Y`, `-2Y`, `-5Y`, `-18M`, `-730d`, `yearAgo`/`monthAgo` über gefilterte Fenster), `cumulative`, `movingAvg(90)`, `parent`, `tuple(shift(...))`, `cubeScope`-Isolation & `calculatedMembers` (Memory-vs-ClickHouse-Parität offline + optional live) |
| `npm run dashboard-polish:check` | Dashboard-/Kachel-CSV-Export (`@widget`-Ausschluss, Formelinjektionsschutz), `messages/{de,en}.json` Tiefenparität & White-Label-Neutralität |
| `npm run dashboard-filters:check` | Globale Dashboard-Filter: URL-Sanitization, Query-String-Roundtrip, nicht-destruktive v1/v2-Overrides, ClickHouse-Phase-2-`shift:base`-Synergie & `cubeScope`-Team-Isolation |
| `npm run alerts:check` | Geplante Digests & Schwellwert-Alarme: Metrik-Extraktion, Schwellwerte, Cooldown, Slack/Teams/Generic/Email-Formatierung, AES-256-GCM-Verschlüsselung & Maskierung, SSRF-Block, BetrVG-Sperre (`perPerson`/Draft/Privat/Ordner), End-to-End-Webhook- & nativer SMTP-Versand (`multipart/alternative`) |
| `npm run brief:check` | Executive Brief & White-Label-Export: XSS-/CSS-/URL-/Logo-Sanitization, Inline-SVG-Charts (`bar`/`line`/`area`/`pie`/`kpi`), skriptfreie HTML-Briefs (`de`/`en`, aktives Filter-Banner), `renderAlertEmailHtml`, Logo-Path-Traversal-/Größen-Guards & BetrVG-`cubeScope`-Isolation |

---

## 7. Änderungsprotokoll (Living Changelog)

| Datum | Änderung | Betroffene Bereiche |
|---|---|---|
| 2026-12-31 | Executive Brief & White-Label-Export (`src/lib/export/{brief,brand-assets}.ts`, `/api/dashboards/[slug]/brief`, `/api/reports/[slug]/brief`): Eigenständige, skriptfreie White-Label-HTML-Briefs mit eingebettetem Markenlogo, Markenpalette, Inline-SVG-Charts (`bar`/`line`/`area`/`pie`/`kpi`), aktiven Dashboard-Filtern & strikter CSP (`default-src 'none'`), `@media print`-Stylesheet & UI-Aktionen auf Dashboards und Reports, RFC-2046-`multipart/alternative`-HTML-Upgrade für SMTP-Digests/Alarme sowie `npm run brief:check` + CI-Einbindung. | Export, Dashboards, Reports, Alerts, Branding, Security, UI, i18n, Tests, CI, Dokumentation |
| 2026-12-30 | Geplante Report-Digests & Schwellwert-Alarme (`0010_alerts.sql`, 22 Tabellen): Dual-Store (`alert_rules`/`alert_deliveries` + JSON-Fallback mit AES-256-GCM-verschlüsselten Webhook-Secrets), SSRF-gehärteter Webhook-Versand (Slack Block Kit, MS Teams MessageCard, Generisches JSON) & nativer Zero-Dep-SMTP/SMTPS/STARTTLS-Client (`SMTP_*`), strikte BetrVG-Isolation (`perPerson`/Privat/Draft/Ordner gesperrt), Worker-Integration (`scripts/sync-worker.ts`), Backup/Restore & `db:import-project`, Admin-API (`/api/admin/alerts*` mit Audit-Log), Einstellungen → **Digests & Alarme** (`AlertsSection.tsx`, 100 % `de`/`en`-Parität) sowie `npm run alerts:check` + CI-Einbindung. | Alerts, Worker, PostgreSQL, Security, BetrVG, API, UI, i18n, Backup/Import, Tests, CI, Dokumentation |
| 2026-12-30 | Globale Dashboard-Filter (`src/lib/dashboard/filters.ts`, `DashboardFilterBar.tsx`): URL-synchronisierte Filterleiste (14 relative Zeit-Presets inkl. 3-/5-Jahres- & YTD-Presets, eigener Datumsbereich, dynamische Teams, Link teilen, Druck-Zusammenfassung) + optionale Dashboard-Standardfilter im Bearbeitungsmodus, nicht-destruktive serverseitige Cube-Overrides unter vollem Erhalt von ClickHouse-Phase-2-Zeitvergleichen & `cubeScope`, Verifikationssuite `npm run dashboard-filters:check` + CI-Einbindung. | Dashboards, Zeitvergleiche, ClickHouse OLAP, UI, i18n, Tests, CI, Dokumentation |
| 2026-12-30 | Foundation Hardening & Live-ClickHouse-CI: Mehrstufige ClickHouse-Baum-Expansion (`CompiledTreeSpec` für `expanded`/`expandAll`/`hiddenParents` mit exakten `depths`/`paths`/`expandable`/`expanded` & Total-Deduplizierung), korrekte HTTP-Fehlercodes (`503`/`403`/`504`/`400`) auf `/api/cubes/{query,drillthrough,[cubeId]/members}`, Migration `0009_home_and_space_access.sql` (20 Tabellen: `user_home_layouts` in PostgreSQL + RBAC-`roles` auf `dashboard_spaces` inkl. Backup/Import & Space-Rollen-Dialog), Leerlauf-Polling in `SyncHistoryPanel` entfernt sowie Live-ClickHouse-24.8-Ausführung von `parity:check`, `phase2:check`, `sql:check` und allen 6 Meilenstein-Suiten in `.github/workflows/reliability.yml` aktiviert. | ClickHouse OLAP, API, PostgreSQL, RBAC, UI, Backup/Import, CI, Dokumentation |
| 2026-12-30 | ClickHouse OLAP Phase 2 & Langfristige Zeitvergleiche: `MAX_SHIFT_OFFSET = 3660` (10 Jahre auf Tagesebene), `MAX_MOVING_AVG_WINDOW = 366`, 5 neue Langfrist-Zeit-Presets (`last_24_months`, `last_3_years`, `last_5_years`, `ytd`, `prev_year_ytd`), partition-geprunte `shift:base`-Hilfsabfragen (`expandDateBoundsForShifts`) für Mehrjahres-Vergleiche über gefilterte Zeiträume, parallele `AuxQuerySpec`s für `tuple`, `parent`, `cumulative`, `movingAvg` und aggregierte/formelbasierte `calculatedMembers` (mit unveränderlicher `cubeScope`-Team-Isolation), `FormulaDialog`-Schnellvorlagen für Zeitvergleiche sowie `npm run phase2:check`-Paritätssuite. | ClickHouse OLAP, Zeitvergleiche, Formelsprache, UI, i18n, Tests, Dokumentation |
| 2026-12-30 | Self-Hosting & White-Label Production Milestone (M1–M6): `/api/health` Readiness (`200`/`503`) vs `?probe=live`, Prerender-Fix (`/denied`, `RootLayout`), Secret-Maskierung inkl. `sourceId`-Test/MCP-Discovery & `db.password`, Request-isolierte LLM-Connections, dynamische Team-Keys in Report-APIs, `Dockerfile`/`docker-compose.prod.yml`/`npm run preflight`, `SETTINGS_DIR/{brand,theme,ai,audit}.json`-Parität & erweiterte `BRAND_*`-Felder, Direct External SQL DB Connector (`kind: "db"`, PG-Cursor + ClickHouse `readonly = 1`, DNS-Pinning & `validateDbSql`), Drei-Wege-Cube-API (`/api/v1/cubes*`, `"cubes"`-Scope, MCP `list_cubes`/`get_cube_metadata`/`query_cube`), Governance-Audit-Log (`0008_audit_logs.sql`, 19 Tabellen, BetrVG §87(1) Nr. 6, `/api/admin/audit`, Settings → Audit), interaktives Dashboard-Refresh/CSV-Export-Polish & vollständige `de`/`en`-i18n-Parität. | Ops, Security, Branding, Konnektoren, API v1, MCP, Governance, PostgreSQL, UI, i18n, Dokumentation |
| 2026-12-22 | Asynchrone Importe, Statusabfrage, Sperrverlängerung, Wiederanlauf und Tests mit parallelen Zugriffen. | Worker, Datenmodell, API, UI, Docker |
| 2026-12-22 | V2-Backup und Restore, JSON-Projektmigration, 0003-Upgrade und 0007 für Team-Keys, Eigentümer ohne lokalen Benutzer, Wiederherstellungstests, gemeinsamer Node-22-kompatibler CLI-Start und GitHub Actions. | PostgreSQL, ClickHouse, Dateien, Reports, Betrieb, CI |
| 2026-12-18 | Initiale lebende Architektur-Dokumentation angelegt (`docs/ARCHITECTURE.md`) und verbindliche Pflege-Regel in `CLAUDE.md` verankert. | Dokumentation, Governance |
| 2026-12-18 | Production Data Pipeline implementiert: `safeFetch` SSRF-/DNS-Pinning, Streaming-Ingestion, ClickHouse Bronze→Silver-Materialisierung, `production.xml` Hardening (Log-TTLs, RAM-Caps, Query-Cache), PostgreSQL-Migration `0006` (Metadaten + `sync_jobs`/`sync_runs`), asynchroner Ingestion-Worker (`npm run worker`), Schema-Drift-Policies, dynamische Teams, Sync-Verlaufs-API/UI und Backup/Restore-CLI (`npm run backup`). | Ingestion, ClickHouse, PostgreSQL, Security, Worker, Ops |
