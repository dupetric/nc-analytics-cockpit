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
    META["Users, Teams, Sources, Cubes, Source Metadata, Dashboards, Spaces, Folders, Reports, Settings"]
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

---

## 3. ClickHouse Medallion-Storage (Bronze → Silver → Gold)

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

**Wechsel von JSON auf PostgreSQL** nach [Betriebsanleitung](RECOVERY.md). `npm run db:migrate` legt das Schema an. `npm run db:import-project` liest direkt aus den Dateispeichern, prüft die Daten in einer Transaktion und rollt standardmäßig zurück. `-- --confirm` übernimmt sie dauerhaft. Konflikte brechen den Import ab. Die Dateien bleiben erhalten. Persönliche Startseiten verwenden weiterhin `DASHBOARDS_DIR/home/`.

### 4.1 Worker-Betrieb (`npm run worker`)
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

1. `npm run backup -- create [--out <neues-Verzeichnis>]` kopiert die konfigurierten JSON-Stores einschließlich Dateizeilen, Reports, Ordnern, Spaces, Startseiten, Snapshots und Queue. Im PostgreSQL-Modus exportiert es zusätzlich alle 18 Anwendungstabellen als Gzip-JSONL mit Sequenzständen in einer Repeatable-Read-Transaktion. Verwaltete Bronze-Tabellen werden aus gespeicherten Quellverweisen ermittelt und in Zeilenreihenfolge gestreamt. Fehlende Tabellen oder unpassende Zeilenzahlen führen zum Abbruch.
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

---

## 6. Verifikations-Suiten

| Befehl | Prüfumfang |
|---|---|
| `npm run typecheck` & `npm run lint` | TypeScript Strict + ESLint |
| `npm run db:smoke` | Alle acht SQL-Dateien bis 0007 mit eingebettetem PostgreSQL (PGlite) |
| `npm run recovery:check` | JSON-Restore, Auswertung einer Dashboard-Kachel, Eigentümer- und Ordnerrechte, Prüfsummen und Überschreibschutz |
| `npm run recovery:integration` | PostgreSQL 17 und ClickHouse 24.8, Rollen-Upgrade, Probelauf, Konflikt-Rollback, idempotenter Import, Restore und Inhaltsvergleich |
| `npm run pipeline:check` | SSRF/DNS-Pinning, Streaming-CSV, Bronze→Silver-Materialisierung, Cron-Evaluation, Schema-Drift-Policies, 0006 mit pg-mem und JSON-Wiederherstellung |
| `npm run sql:check` | ClickHouse 24.8 SQL-Sandbox, BetrVG-Isolation, 10 direkte Engine-Angriffe, View-SQL-Fork |
| `npm run golden:check` | 1.590 OLAP-Golden-Master-Abfragen |
| `npm run builder2:check` | 101 Report-Builder-v2- & i18n-Paritätsprüfungen |
| `npm run mcp:source:check` & `npm run sources:check` | Alle 5 nicht-TiDi-Konnektoren (API, CSV, Excel `.xlsx`, Jira, MCP) |

---

## 7. Änderungsprotokoll (Living Changelog)

| Datum | Änderung | Betroffene Bereiche |
|---|---|---|
| 2026-12-22 | Asynchrone Importe, Statusabfrage, Sperrverlängerung, Wiederanlauf und Tests mit parallelen Zugriffen. | Worker, Datenmodell, API, UI, Docker |
| 2026-12-22 | V2-Backup und Restore, JSON-Projektmigration, 0003-Upgrade und 0007 für Team-Keys, Eigentümer ohne lokalen Benutzer, Wiederherstellungstests, gemeinsamer Node-22-kompatibler CLI-Start und GitHub Actions. | PostgreSQL, ClickHouse, Dateien, Reports, Betrieb, CI |
| 2026-12-18 | Initiale lebende Architektur-Dokumentation angelegt (`docs/ARCHITECTURE.md`) und verbindliche Pflege-Regel in `CLAUDE.md` verankert. | Dokumentation, Governance |
| 2026-12-18 | Production Data Pipeline implementiert: `safeFetch` SSRF-/DNS-Pinning, Streaming-Ingestion, ClickHouse Bronze→Silver-Materialisierung, `production.xml` Hardening (Log-TTLs, RAM-Caps, Query-Cache), PostgreSQL-Migration `0006` (Metadaten + `sync_jobs`/`sync_runs`), asynchroner Ingestion-Worker (`npm run worker`), Schema-Drift-Policies, dynamische Teams, Sync-Verlaufs-API/UI und Backup/Restore-CLI (`npm run backup`). | Ingestion, ClickHouse, PostgreSQL, Security, Worker, Ops |
