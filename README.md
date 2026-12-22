# Analytics Cockpit

Analytics for the team leads of netcup customer support (Team Basic and Team Technical). It shows daily KPIs, a list of things that need attention, ticket flow with a forecast, and team performance. It also has a question field ("Frag das Cockpit") that answers in German, using live TiDi data.

- **Login:** single sign-on through ADFS (or Entra ID) using OIDC. Only members of the configured AD groups get in.
- **Data:** TiDi through its MCP server. A scheduled job pre-generates the dashboard report, and the question field queries TiDi live.
- **LLM:** [netcup LLM inference](https://llm-landingpage.netcup.net/docs-en.html) through its OpenAI-compatible API. The browser never talks to the LLM or to TiDi; the server does.

```
Browser ──▶ Next.js (UI + API routes)
              ├─ /api/auth/*          OIDC login against ADFS, AD group check, signed session cookie
              ├─ /api/ask             question → LLM (Qwen3.6) ⇄ TiDi MCP tools → JSON answer
              ├─ /api/reports/generate (cron, token) → LLM (DeepSeek V4) ⇄ TiDi MCP → data/reports/<team>/latest.json
              └─ /                    dashboard, renders the latest report
```

## Quick start (local, with sample data)

Requires Node.js 20.9 or newer.

```bash
cp .env.example .env.local      # AUTH_MODE=dev, TIDI_MODE=mock are preset
npm install
npm run dev                     # http://localhost:3000
```

Without `LLM_API_KEY` the dashboard still works, but the question field returns an error. To make it answer, create a key in the [LLM panel](https://llm-landingpage.netcup.net/docs-en.html) and put it in `.env.local`. In mock mode the LLM then uses built-in sample tools, so the full question loop runs without TiDi.

## Configuration

All settings are environment variables. `.env.example` lists every one with a comment. The most important ones:

| Variable | Purpose |
|---|---|
| `AUTH_MODE` | `oidc` (production) or `dev` (no login; refused when `NODE_ENV=production`) |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | ADFS application group or Entra app registration |
| `OIDC_GROUPS_CLAIM` | Name of the claim that carries the AD groups (ADFS: whatever your claim rule emits, usually `group`; Entra: `groups`) |
| `AUTH_GROUP_BASIC`, `AUTH_GROUP_TECHNICAL`, `AUTH_GROUP_ALL` | Which AD groups give access to which team. Anyone in none of them gets "Kein Zugriff". |
| `LLM_API_KEY`, `LLM_MODEL_ASK`, `LLM_MODEL_REPORTS` | netcup LLM gateway |
| `TIDI_MODE`, `TIDI_MCP_URL`, `TIDI_API_URL`, `TIDI_TOKEN` | TiDi MCP server and REST API (one personal access token for both) |
| `TIDI_MCP_ALLOWED_TOOLS` | Allowlist of the MCP tools the LLM may call |
| `REPORTS_TOKEN` | Bearer token for the report endpoint |
| `REPORT_DEFINITIONS_DIR` | Where the report editor stores team reports (default `data/report-definitions`) |

## ADFS setup (for IT)

1. In ADFS management, create an **Application Group** of type *Server application accessing a web API*. If the cockpit is the only consumer, *Web browser accessing a web application* also works.
2. Set the redirect URI to `https://<cockpit-host>/api/auth/callback`. For logout, also allow `https://<cockpit-host>/denied?reason=logout`.
3. Generate a client secret and send `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET` to the operators over a safe channel.
4. Add issuance transform rules:
   - **Send LDAP Attributes as Claims:** `Display-Name` → `name`, `E-Mail-Addresses` → `email`.
   - **Send Group Membership as a Claim**, or a custom rule with `Token-Groups - Unqualified Names` → `group`.
5. Grant the scopes `openid`, `profile`, `email` and `allatclaims`. ADFS puts the custom claims into the ID token only when `allatclaims` is requested.
6. Create the AD groups (e.g. `CS-Cockpit-Basic`, `CS-Cockpit-Technical`, `CS-Cockpit-All`) and add the selected people.

The issuer is `https://<adfs-host>/adfs`. The app reads `/.well-known/openid-configuration` from it.

**Switching to Entra ID** is a configuration change only. Use the issuer `https://login.microsoftonline.com/<tenant>/v2.0` and enable the `groups` claim in the app registration's token configuration. Entra sends group **object IDs**, so put the IDs into `AUTH_GROUP_*`. Drop `allatclaims` from `OIDC_SCOPE`.

## TiDi MCP

Set `TIDI_MODE=mcp` and either:

- **Remote (streamable HTTP):** `TIDI_MCP_URL` (`https://tidi.3si.anexia.dev/mcp`) plus `TIDI_TOKEN`, sent as a Bearer token, or
- **Local process (stdio):** `TIDI_MCP_COMMAND` plus `TIDI_MCP_ARGS`.

**Safety:** the LLM must never be able to change tickets. If `TIDI_MCP_ALLOWED_TOOLS` is set, only those tools are exposed. If it is empty, only tools that declare `readOnlyHint` or are named like lookups (`get_…`, `list_…`, `search_…` and so on) are exposed. The hidden tools are logged at connect time. **Set an explicit allowlist in production.**

Open points once the real TiDi tool list is known:

- **Team scoping:** in mock mode the server enforces that a lead only sees their own team. With the real MCP, the team is only given to the LLM as context. For hard enforcement, wrap the TiDi tools (in `src/lib/tidi/mcp.ts`) so that the team or queue filter is always injected from the session.
- **Deterministic KPIs:** the report job currently has the LLM collect the numbers and return them as JSON, which is validated against `src/lib/report/schema.ts`. Once the tool names are known, the KPI, queue, flow and team numbers should come from direct tool calls (or the TiDi API). The LLM should then only write the "Handlungsbedarf" texts and the forecast commentary.

## Datenbank (PostgreSQL, Historienspeicher)

Ohne `DATABASE_URL` verwendet das Cockpit lokale JSON-Dateien. Mit PostgreSQL
liegen Cubes, Quellen, Dashboards, Spaces und Ordner in der Datenbank. Die
Startseiten bleiben Dateien, Editor-Reports und Snapshots verwenden beide Speicher.
**Vor einem Wechsel des Speichermodus** die [Betriebsanleitung](docs/RECOVERY.md)
lesen und im bisherigen Modus sichern. Die Schema-Migration übernimmt keine JSON-Daten.

Lokale Entwicklung (Docker):

```bash
docker compose -f docker-compose.yml up -d                      # PostgreSQL 17 auf :5432
DATABASE_URL=postgres://cockpit:cockpit@localhost:5432/cockpit  # in .env.local setzen
npm run db:migrate                                              # Schema anlegen/aktualisieren
npm run db:import-project -- --dry-run                         # bestehendes JSON-Projekt prüfen
```

Der Stack startet außerdem **pgAdmin** (Web-UI unter `http://localhost:5555`,
Login `cockpit@localhost` / `cockpit`; als Server-Host `db` angeben).

Skripte:

| Script | Zweck |
|---|---|
| `npm run db:migrate` | wendet ausstehende Migrationen aus `migrations/*.sql` in Transaktionen an (protokolliert in `_migrations`) |
| `npm run db:status`  | zeigt, ob die DB aktiv ist, Verbindungs- und Migrationsstand |
| `npm run db:smoke`   | alle Migrationen in eingebettetem PostgreSQL (PGlite) |
| `npm run db:import-project` | Projektübernahme mit Rollback als Standard, `-- --confirm` für dauerhafte Übernahme |
| `npm run backup -- create` | V2-Sicherung nach `backups/`. Prüfung und Restore gemäß [Anleitung](docs/RECOVERY.md) |
| `npm run recovery:check` | Wiederherstellung eines Testprojekts inklusive Report und Berechtigungen |
| `npm run db:import`  | importiert `REPORTS_DIR/<team>/latest.json` in die DB |

Tabellen: `snapshots` (voller JSON-Dashboard-Stand), `metric_daily` (Tageswerte
je Kennzahl/Team: day/7d/30d), `metric_hourly` (stündliche Momentaufnahmen),
plus Grundtabellen `users` (Rollen), `data_sources` (Issue 5),
`reports`/`report_runs` (Issues 3/6).

Betrieb: regelmäßige PostgreSQL-Backups (`pg_dump`); die volle Anleitung liegt
im Epic-Dokument (`docs/jira-epic-analytics-plattform.txt`, „Server und
PostgreSQL inkl. Backup").

## Reports

The dashboard reads `REPORTS_DIR/<team>/latest.json`. A dated copy is kept next to it.

```bash
npm run reports              # local, both teams
npm run reports -- basic     # one team
```

In production, a scheduler calls the endpoint, for example every workday at 06:00:

```bash
curl -fsS -X POST -H "Authorization: Bearer $REPORTS_TOKEN" https://<cockpit-host>/api/reports/generate
```

In mock mode no report files are needed. The dashboard falls back to the sample data.

### MDX-Reports (Issue #6)

Neben dem Dashboard gibt es eine eigene Seite **`/reports`** mit selbst erstellten
MDX-Reports (Kennzahlen, Charts, Tabellen, Fließtext). Die Report-Dateien liegen
versioniert im Repo unter `reports/*.mdx` und werden serverseitig mit
`next-mdx-remote/rsc` kompiliert. Ein eigener Report ist eine neue Datei
`reports/<slug>.mdx`:

```mdx
---
title: Wochenreport Team Basic
description: Kurzbeschreibung für die Übersicht
team: basic              <!-- basic | technical – liefert den Snapshot für die Widgets -->
---

# Wochenreport

<KpiBand horizon="day" />

<Ticketfluss />
```

Erlaubte Bausteine (Allowlist in `src/lib/report/mdx/allowlist.tsx`):

| Baustein | Zweck |
|---|---|
| `<KpiBand horizon="day\|7d\|30d" />` | KPI-Zeile aus dem Team-Snapshot |
| `<Handlungsbedarf />` | erkannte Auffälligkeiten aus dem Snapshot |
| `<Ticketfluss />` | Ticketfluss-Chart mit Prognose |
| `<OpenByQueueTable />` | offene Tickets nach Queue |
| `<MembersTable />` | Teamstatistik |
| `<Stat label="…" value="…" status="ok\|warn\|bad" … />` · `<StatGrid>` | eigene KPI-Karte(n) |
| `<Chart type="bar\|line" categories="…" values="…" … />` | einfaches Diagramm |
| `<Callout type="info\|good\|warn\|bad" title="…">` | Markdown-Hinweisbox |

**Sicherheit:** MDX ist Code, und es gilt die Allowlist-Regel (nur die Bausteine oben,
siehe `src/lib/report/mdx/allowlist.tsx`). VCS-Reports kommen ausschließlich aus dem
Repo (nie vom LLM), JavaScript-Ausdrücke werden beim Kompilieren entfernt (`blockJS`),
Imports/Exports sind im RSC-Modus verboten und `script`/`iframe`/`form`/`image`-
Elemente werden herausgefiltert. Die Daten-Widgets lesen ihre Zahlen aus dem Team-
Snapshot – nur `Stat`/`Chart` nehmen Werte direkt entgegen (review-bar in der `.mdx`).
Kein rohes HTML, kein `dangerouslySetInnerHTML`. Editor-Reports (Issue #3, unten) sind
Nutzereingaben und unterliegen derselben Allowlist plus Publish-Guard.

### Editor-Reports (Issue #3)

Teams mit der Rolle `report_editor` (pro Team; global `admin` darf überall) können sich
Reports selbst bauen – auf **Desktop**: „+ Neuer Report“ auf `/reports` legt direkt einen
leeren Entwurf an und öffnet den Editor (`/reports/editor/<slug>`). Dort pflegst du
Titel, Beschreibung und Team (Team-Auswahl nur für Teams, in denen du `report_editor`
bist) und baust den Inhalt mit einer eazyBI-artigen Insert-Toolbar (Baustein-Kacheln aus
`src/lib/report/editor/blocks.ts`) – MDX-Quelltext links, Live-Vorschau rechts.
Editor-Reports liegen als `REPORT_DEFINITIONS_DIR/<slug>.json` (Standard
`data/report-definitions/`; bei gesetzter `DATABASE_URL` in der Postgres-Tabelle
`report_definitions`) und erscheinen neben den VCS-Reports auf `/reports`. Entwürfe
sehen nur die Editoren des Teams, veröffentlichte Reports das ganze Team. Für
Handy/Laptop-Small-Screens gibt es keinen Editormodus.

**Publish-Guard:** Beim Veröffentlichen wird der MDX gegen die _gleiche_ Allowlist
geprüft wie im Issue #6-Modell: serverseitiges `compileMDX` gegen
`src/lib/report/mdx/allowlist.tsx` plus ein deterministischer Tag-Scan
(`src/lib/report/editor/validate.ts`), der an der Publish-Stelle keine
Großbuchstaben-Komponenten außerhalb der Allowlist zulässt – `compileMDX` allein
fiele bei unbekannten Komponenten erst beim Rendern auf (500 auf der Ansicht).
Vorschau (`/preview/[slug]`) und Ansicht laufen über dieselbe Prüfung, sodass ein
kaputter Entwurf eine Fehlerkarte statt eines 500ers zeigt. Die Deny-Listen-Regeln
(`script`/`iframe`/`form`/`img`, `blockJS`, RSC ohne Imports) gelten unverändert.

### Cube-Modell (MDX-Subset)

Die Reporting-Ebene wird durch ein eazyBI-artiges _logisches Cube-Modell_ erweitert:
Cubes sind Schemas (Dimensionen + Measures) über den vorhandenen Team-Snapshots,
keine materialisierten OLAP-Lager. Eine MDX-Subset-Query aggregiert die
extrahierten Fakten zur Laufzeit:

```
SELECT NON EMPTY {Measures.offene} ON COLUMNS,
       NON EMPTY {[Alter].Members} ON ROWS
FROM [tickets]
WHERE [Queue].[Rootserver]
```

- **Registry:** `src/lib/cube/cubes.ts` – aktuell `[tickets]`, `[eingang]`,
  `[mitarbeiter]`; ein neuer Cube = Schema + Fact-Extractor in `src/lib/cube/facts.ts`.
  Ein Report darf **beliebig viele** Cubes nutzen: Jede Query referenziert genau einen
  via `FROM [cubeId]`. (Mehrere Cubes pro Report, nicht auf zwei fixiert.)
- **Engine:** Parser (`src/lib/cube/mdx.ts`) + Sandbox-Evaluator (`src/lib/cube/eval.ts`).
  Der Parser ist deklarativ (kein Code), kennt nur `SELECT`/`{Measures.…}`/`ON COLUMNS`/
  `ON ROWS`/`.Members`/`FROM`/`WHERE` und weist unbekannte Zeichen, offene Klammern und
  falsche Referenzen ab; der Evaluator prüft zusätzlich, dass Dimensions-/Measure-/
  Mitgliedsnamen wirklich im Cube-Schema stehen.
- **Berechnete Measures:** Ein Measure mit `calculated` (z. B. `"eingang - geschlossen"`
  oder `"geschlossen / eingang * 100"`) wird **nach der Zeilen-Aggregation** ausgewertet
  (klassische MDX-Semantik) und darf Basis- **und** andere berechnete Measures
  verketten. Ausdrücke sind auf `+ - * /` und Klammern beschränkt und werden von
  `src/lib/cube/expr.ts` geparst – kein `eval`, kein Code. Unbekannte Referenzen und
  zirkuläre Abhängigkeiten verhindern das Ausführen/Veröffentlichen (deutsche Fehler).
- **Eingebunden:** Der `QueryCube`-Baustein (`src/lib/report/mdx/query-cube.tsx`)
  rendert jede Query als Tabelle und optional als ECharts-Diagramm
  (`chart="auto|bar|line|off"`) über denselben Pipeline-Einstieg wie die Engine-API
  (`src/lib/cube/run.ts`, `runCubeQuery`/`validateCubeQuery`). Der Provider
  (`src/lib/report/mdx/context.tsx`) löst Queries beliebig vieler Cubes pro Report
  auf, keyed nach `cubeId`, und cached sie.
- **Publish-Sicherheit:** dieselbe Sandbox validiert jede `QueryCube`-Query über
  `queryCubeErrors` (`src/lib/cube/guard.ts`) – unbekannte Cubes/Measures/Dimensionen/
  Mitglieder werden abgelehnt, bevor etwas gerendert oder veröffentlicht wird. Der
  Report-Editor (Issue #3) bindet das als Publish-Guard ein; die Validierung selbst
  liegt hier in der Engine.
- **Check:** `npm run cube:check` führt Beispiel-Queries gegen die Mock-Snapshots aus
  und zeigt die Raster (inkl. Fehlerbehandlung); `npm run guard:check` testet die
  `<QueryCube … />`-Extraktion (gültig/kaputt/Code-Blöcke).

### Cube-API (REST)

Die Engine ist zusätzlich über HTTP erreichbar – lesende Metadaten-Endpunkte plus
MDX-Ausführung, dieselbe Sandbox-Pipeline wie `QueryCube`. Damit können spätere
Anwendungen (z. B. ein grafischer Report-Builder) Dimensionen/Measures dynamisch
abfragen, ohne an interne Funktionen gebunden zu sein (nur angemeldete Benutzer;
Schnittstelle siehe `src/app/api/cubes/*` und `src/app/api/mdx/execute/route.ts`):

```text
GET  /api/cubes                        → Liste (id, label, Beschreibung, Dim-/Measure-Keys)
GET  /api/cubes/{cubeId}               → Weiterleitung auf …/metadata
GET  /api/cubes/{cubeId}/metadata      → volles Schema (Dimensionen + Measures inkl. berechneter)
GET  /api/cubes/{cubeId}/dimensions    → Dimensionen (Mitglieder + Labels)
GET  /api/cubes/{cubeId}/measures      → Measures (aggregate, decimals, calculated)

POST /api/mdx/execute                  → Body { cube, query, team } → Ergebnis-Raster
     { cube, query, validateOnly: true } → Schema-Check wie Publish-Guard (ohne Snapshot)
```

Die Team-Berechtigung für `POST /api/mdx/execute` folgt den Report-View-Regeln
(Mitglied des Teams bzw. Admin); die Serialisierung teilen sich Routen und Tests
(`src/lib/cube/api.ts`).

## API & MCP (Issue #10)

Jede Lese-Funktion ist über drei Wege erreichbar: **UI**, **OpenAPI-API** (`/api/v1/*`)
und **MCP-Server** (`/mcp`). Alle nutzen denselben read-only Service
(`src/lib/api/data.ts`) mit denselben Scope-/Rollen-Regeln wie die UI.

- **Auth:** persönliche Access-Tokens (`pcp_…`) aus der `tokens`-Tabelle (nur der
  SHA-256-Hash wird gespeichert). Ein Token gehört genau einem Benutzer; seine Rechte
  sind die **Schnittmenge** aus den (frisch aus der DB geladenen) Rollen/Teams des
  Benutzers und dem Token-Scope.
- **Token vergeben** per CLI oder in den Einstellungen:

  ```bash
  npm run tokens -- create <username> --name="CI" --scopes=reports,forecast --days=90
  npm run tokens -- list
  npm run tokens -- revoke <id>
  ```
  Scopes: `read` bzw. `*` = alle Lese-Tools; sonst eine Liste aus
  `situation, actions, teamstats, reports, forecast`.
- **API (OpenAPI):** `/api/v1/me`, `/api/v1/situation`, `/api/v1/actions`,
  `/api/v1/team-stats`, `/api/v1/reports`, `/api/v1/forecast`. Spec unter
  `/api/v1/openapi.json`, **self-hosted Swagger UI** unter `/api/v1/docs`
  (kein CDN). Aufruf:

  ```bash
  curl -H "Authorization: Bearer $TOKEN" "http://localhost:3000/api/v1/situation?scope=technical"
  ```
- **MCP:** streamable HTTP unter `/mcp` (stateless, JSON-Responses), Tools:
  `get_situation`, `get_actions`, `get_team_stats`, `get_report`, `get_forecast`.
  Gleicher `Authorization: Bearer`-Header.
- **Risiko:** alle Tools sind read-only und team-/rollen-beschränkt. Neue Schreib-
  oder LLM-Funktionen brauchen vor der Umsetzung eine Risikoeinschätzung und
  explizite Freigabe (siehe `CLAUDE.md`).

## Deployment

```bash
docker build -t netcup-analytics-cockpit .
docker run -d -p 3000:3000 --env-file .env.production -v cockpit-data:/app/data netcup-analytics-cockpit
```

Run it behind the internal reverse proxy with HTTPS. `APP_URL` must be the public `https://` URL, because session cookies are then marked `Secure`. Run a single instance: the rate limiter for the question field lives in memory.

## Security and privacy notes

- Auth is checked in every page and API route (`getUser()`), not only in middleware.
- Sessions are HS256-signed, httpOnly, SameSite=Lax cookies that last 8 hours. Logout is POST-only and also ends the ADFS session.
- The login uses PKCE, state and nonce.
- The question field allows at most 500 characters and 30 questions per 10 minutes per user. Every question and tool call is logged with the user's `sub`, as an audit trail.
- The LLM's answers are rendered as plain text, never as HTML.
- Fonts are self-hosted, so the browser makes no requests to Google.
- **This cockpit evaluates individual employee performance.** Before go-live, clarify use and retention with the data protection officer and the works council. In Germany, technical systems that can monitor performance are subject to co-determination under §87(1) no. 6 BetrVG.

## Project layout

```
src/app/                 pages (dashboard, denied) and API routes
src/components/          UI, ported from the mockup
src/lib/auth.ts, oidc.ts, session.ts   login, groups → teams, session cookie
src/lib/llm.ts           netcup gateway client and tool-use loop
src/lib/ask.ts           question field: prompt, answer format
src/lib/tidi/            TiDi access: MCP client and mock
src/lib/report/          report schema, sample data, generation, storage, MDX editor
src/lib/report/editor/   report editor: JSON store, blocks, allowlist tag-scan (validate.ts)
src/lib/report/mdx/      server-side MDX render: allowlist, widgets, report context
scripts/                 report generation CLI
```

## Hintergrundimporte

Für den Import bestehender API-Quellen über die Oberfläche in einem zweiten Terminal `npm run worker` starten. Ohne Worker bleiben Aufträge in der Warteschlange. Im Sync-Verlauf unter `/data` sind Status und Wiederholungen sichtbar. Für einen einzelnen Durchlauf genügt `npm run worker -- --once`.

Das separate Worker-Image entsteht mit `docker build --target worker -t cockpit-worker .`. Web und Worker mit denselben Datenbankzugängen, Schlüsseln und gemeinsamen Datenverzeichnissen betreiben. Vor einem Restore beide Prozesse anhalten. Details stehen in [Abschnitt 4.1 der Architektur](docs/ARCHITECTURE.md).
