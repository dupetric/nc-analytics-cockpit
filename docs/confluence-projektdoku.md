# netcup Analytics Cockpit – Projektdokumentation

> **Stand:** 18.11.2026 · **Status:** Prototyp, läuft lokal mit Live-Daten aus der TiDi-Testinstanz · **Ansprechpartner:** Dusko Petric

## 1. Worum geht es?

Das netcup Analytics Cockpit ist eine interne Web-Anwendung für Auswertungen. Gestartet ist es als Cockpit für die Teamleads im Kundensupport (Team Basic und Team Technical). Langfristig soll es eazyBI ablösen und auch Auswertungen für weitere Abteilungen und für Mitarbeitende (eigene Leistung) bieten.

Das Cockpit zeigt heute:

| Bereich | Inhalt |
|---|---|
| **Überblick** | Kennzahlen des gewählten Teams: aktive Tickets, wartende Tickets, Geschlossen, Wiedereröffnet, KI-Antworten (wie generiert / leicht angepasst / neu promptiert) |
| **Handlungsbedarf** | Hinweise nach festen Regeln, z. B. „über 20 Tickets länger als 4 h ohne Kommentar“, steigende Reopen-Quote, sinkende Abschlüsse, wachsender Rückstau |
| **Ticketfluss** | Geschlossene und wiedereröffnete Tickets pro Kalenderwoche; unter „Alle Teams“ zusätzlich der Eingang |
| **Teamstatistik** | Pro Teammitglied (Tabelle) bzw. pro TiDi-Team (Diagramm) |
| **Frag das Cockpit** | Fragefeld: Fragen auf Deutsch, Antwort mit Live-Zahlen aus TiDi, auf Wunsch mit Diagramm, Prognosen immer mit Diagramm |

Oben lassen sich Team (Technical / Basic / Beide / Alle Teams), Zeitraum sowie heller/dunkler Modus umschalten.

## 2. Architektur im Überblick

```
Browser
   │  (nur HTML/JS, spricht nie direkt mit TiDi oder dem LLM)
   ▼
Next.js-Anwendung (ein Container, UI + Server)
   ├─ Anmeldung        ──▶ ADFS (OIDC, Single Sign-on, AD-Gruppen)
   ├─ Dashboard-Daten  ──▶ TiDi REST-API (lesend)
   └─ Fragefeld        ──▶ netcup LLM-Gateway (Qwen)
                              ⇄ Werkzeuge auf dem Server ──▶ TiDi REST-API
```

Wichtige Grundsätze:

* **Alles läuft über den Server.** Der Browser bekommt nur fertige Zahlen. Tokens und API-Schlüssel verlassen nie den Server.
* **Nur lesend.** Das Cockpit kann in TiDi nichts ändern – weder direkt noch über das LLM.
* **Das LLM rechnet nicht selbst.** Es ruft Werkzeuge auf, die der Server bereitstellt. Zahlen, Kalenderwochen, Summen und Prognosen berechnet der Server; das LLM formuliert nur die Antwort.
* **Keine Datenbank (noch).** Alle Zahlen kommen live aus TiDi und werden nur kurz zwischengespeichert (2–3 Minuten).

## 3. Technik

| Baustein | Technologie |
|---|---|
| Anwendung | Next.js 15 (App Router), React 19, TypeScript (strict) |
| Diagramme | Apache ECharts 6 |
| Anmeldung | ADFS über OpenID Connect (`openid-client`, PKCE), Sitzung als signiertes Cookie (`jose`) |
| LLM | netcup LLM-Gateway (OpenAI-kompatibel), `openai`-SDK |
| TiDi | REST-API `/api/v1` (Hauptweg), MCP-Server `/mcp` (optional) |
| Validierung | `zod` (Konfiguration, Anfragen, LLM-Antworten) |
| Styling | eigenes CSS, netcup-CD-Farben, Schrift Titillium Web (selbst gehostet, keine Anfrage an Google) |
| Betrieb | ein Docker-Container (`output: standalone`) hinter dem internen Reverse-Proxy |

## 4. Externe Systeme

### 4.1 ADFS (Anmeldung)
* Single Sign-on über OIDC. Wechsel zu Entra ID ist nur eine Konfigurationsänderung.
* Zugriff ausschließlich über AD-Gruppen im Token:
  * `AUTH_GROUP_BASIC` → Team Basic
  * `AUTH_GROUP_TECHNICAL` → Team Technical
  * `AUTH_GROUP_ALL` → beide Teams und „Alle Teams“
* Wer in keiner Gruppe ist, sieht „Kein Zugriff“.
* Sitzung: 8 Stunden, httpOnly-Cookie, Abmeldung beendet auch die ADFS-Sitzung.
* Einrichtung durch die IT: siehe CORPIT-Ticket bzw. Abschnitt „ADFS setup“ in der README.

### 4.2 TiDi (Ticketdaten)
* Testinstanz: `https://tidi.3si.anexia.dev` – REST-API unter `/api/v1`, MCP unter `/mcp`.
* Zugriff mit einem Personal Access Token. Der Token sieht genau das, was die Rolle seines Besitzers erlaubt. **Für Produktion wird ein technischer Account benötigt.**
* Die API-Beschreibung liegt im Projekt unter `docs/tidi-openapi.json` (TiDi API 0.5.0).
* Verwendete Daten: Team-Statistiken, Performance pro Woche/Tag, aktive Tickets (nur Zählwerte und Metadaten), Ticketfluss, KI-Antworten.
* **Es werden keine Tickettexte, Kundendaten oder E-Mail-Adressen an das LLM gegeben.**

### 4.3 netcup LLM-Gateway
* `https://llm-gateway.netcup.net/v1`, OpenAI-kompatibel.
* Fragefeld: **Qwen3.6-35B-A3B** (schnell, ca. 2–5 Sekunden).
* Berichte: **DeepSeek-V4-Flash-0731**.

## 5. Wie das Fragefeld funktioniert

1. Die Frage geht an den Server (`/api/ask`). Der Server prüft Anmeldung, Team-Berechtigung und Limit (max. 500 Zeichen, 30 Fragen pro 10 Minuten).
2. Der Server schickt die Frage mit einer Liste von Werkzeugen an Qwen, z. B. `get_team_performance`, `get_waiting_tickets`, `get_forecast`.
3. Qwen **muss** im ersten Schritt ein Werkzeug aufrufen. Bei Zukunftsfragen wird `get_forecast` erzwungen.
4. Der Server führt das Werkzeug aus – immer nur für die Teams, die die angemeldete Person sehen darf – und gibt das Ergebnis an Qwen zurück.
5. Qwen formuliert die Antwort als JSON (Titel, Absätze, Stichpunkte, Datenbasis). Diagramme nur, wenn danach gefragt wurde; Prognose-Diagramme baut der Server selbst.
6. Der Browser zeigt die Antwort als reinen Text (nie als HTML) und zeichnet das Diagramm mit ECharts.

Jede Frage und jeder Werkzeugaufruf wird mit der Benutzerkennung protokolliert (Audit).

**Prognosen:** gedämpfter linearer Trend über die abgeschlossenen Kalenderwochen, mit 80-%-Band. Berechnet in `src/lib/tidi/forecast.ts`.

## 6. Projektstruktur

```
netcup-analytics-cockpit/
├─ src/app/                    Seiten und API-Routen
│  ├─ page.tsx                 Dashboard (lädt Live-Daten serverseitig)
│  ├─ denied/                  „Kein Zugriff“ / „Abgemeldet“
│  └─ api/
│     ├─ auth/                 Login, Callback, Logout (ADFS)
│     ├─ ask/                  Fragefeld
│     ├─ reports/generate/     Berichtserstellung (per Token, für Zeitsteuerung)
│     └─ health/               Statusprüfung
├─ src/components/             Oberfläche (Cockpit, Nav, Kpis, Actions, WeeklyFlow,
│                              TeamStats, AiAnswers, Ask, AnswerChart, EChart, ThemeToggle)
├─ src/lib/
│  ├─ config.ts                alle Einstellungen (Umgebungsvariablen, geprüft)
│  ├─ auth.ts, oidc.ts, session.ts   Anmeldung, Gruppen → Teams, Sitzungscookie
│  ├─ teams.ts                 Teams und Auswahl (Technical/Basic/Beide/Alle)
│  ├─ llm.ts                   LLM-Client und Werkzeug-Schleife
│  ├─ ask.ts                   Fragefeld: Prompt, Antwortformat, Diagrammregeln
│  ├─ tidi/
│  │  ├─ api.ts                REST-Zugriff auf TiDi
│  │  ├─ situation.ts          Daten für alle Dashboard-Bereiche
│  │  ├─ actions.ts            Regeln für „Handlungsbedarf“ (alle Schwellwerte)
│  │  ├─ tickets.ts            aktive Tickets laden (mit Cache)
│  │  ├─ ai-answers.ts         KI-Antworten pro Team
│  │  ├─ forecast.ts           Prognoseberechnung
│  │  ├─ api-tools.ts          Werkzeuge für das LLM (REST)
│  │  ├─ mcp.ts                Werkzeuge über den TiDi-MCP-Server
│  │  └─ mock.ts               Beispieldaten für die Entwicklung
│  └─ report/                  Berichtsschema, Beispieldaten, Erstellung, Ablage
├─ scripts/                    Kommandozeile: Berichte, TiDi- und MCP-Prüfung
├─ docs/                       TiDi-API-Beschreibung, Jira-Epic, diese Doku
├─ .env.example                alle Einstellungen mit Erklärung
├─ CLAUDE.md                   ausführliche Regeln für die Weiterentwicklung
└─ README.md                   Einrichtung und Betrieb (englisch)
```

## 7. Konfiguration

Alle Einstellungen sind Umgebungsvariablen. `.env.example` listet jede Variable mit Erklärung. Die wichtigsten:

| Variable | Zweck |
|---|---|
| `AUTH_MODE` | `oidc` (Produktion) oder `dev` (ohne Anmeldung, nur lokal – in Produktion gesperrt) |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | ADFS-Anbindung |
| `AUTH_GROUP_BASIC`, `AUTH_GROUP_TECHNICAL`, `AUTH_GROUP_ALL` | AD-Gruppen für den Zugriff |
| `TIDI_API_URL`, `TIDI_TOKEN` | TiDi REST-API und Token |
| `TIDI_TEAM_ID_BASIC`, `TIDI_TEAM_ID_TECHNICAL` | Zuordnung Cockpit-Team ↔ TiDi-Team |
| `ASK_TOOLS` | Werkzeuge im Fragefeld: `api`, `mcp` oder `mock` |
| `LLM_API_KEY`, `LLM_MODEL_ASK`, `LLM_MODEL_REPORTS` | netcup LLM-Gateway |
| `REPORTS_TOKEN` | Token für die zeitgesteuerte Berichtserstellung |

Geheimnisse (Tokens, Schlüssel) stehen nur in `.env.local` bzw. in der Produktionsumgebung, **nie im Code oder in Confluence**.

## 8. Lokal starten

Voraussetzung: Node.js 20.9 oder neuer.

```
cd C:\Users\<user>\dev\netcup-analytics-cockpit
npm install
npm run dev
```

Danach http://localhost:3000 öffnen. Ohne TiDi-Zugang läuft das Cockpit mit Beispieldaten (`TIDI_MODE=mock`, `AUTH_MODE=dev`).

Weitere Befehle:

| Befehl | Zweck |
|---|---|
| `npm run typecheck` / `npm run lint` | Prüfungen vor jeder Übergabe |
| `npm run build` | Produktions-Build |
| `npm run tidi:check` | Verbindung zur TiDi-API testen |
| `npm run mcp:inspect` | Werkzeuge des TiDi-MCP-Servers auflisten |

## 9. Betrieb (Ziel)

* Ein Docker-Container hinter dem internen Reverse-Proxy mit HTTPS.
* **Nur eine Instanz**, weil das Frage-Limit im Speicher liegt.
* Health-Check: `/api/health`.
* Protokolle: eine JSON-Zeile pro Ereignis (`event`-Feld), ohne Tokens oder Cookies.

## 10. Bekannte Grenzen der Daten

| Thema | Stand |
|---|---|
| Erstantwortzeit | gibt es in der TiDi-API nicht – daher „ohne Kommentar“ als Näherung |
| Eingang | nur systemweit und nur für die letzten 30 Tage |
| Eingang pro Team | gibt es nicht |
| Online-Zeiten | unzuverlässig, werden nicht angezeigt |
| Wochendaten | erst ab KW 38/2026 (Start von TiDi) |
| Historie | wird noch nicht gespeichert – ältere Werte gehen verloren (siehe Epic, Story 1) |

## 11. Datenschutz und Mitbestimmung

Das Cockpit zeigt Leistungsdaten einzelner Mitarbeitender. Vor dem Produktivbetrieb müssen **Datenschutzbeauftragte und Betriebsrat** zustimmen (§ 87 Abs. 1 Nr. 6 BetrVG): Zweck, wer was sieht, Aufbewahrung, Protokollierung. Neue personenbezogene Kennzahlen oder Rankings werden nur nach Abstimmung eingebaut.

## 12. Offene Punkte

* Technischer TiDi-Account statt persönlichem Token
* Produktions-Hostname und ADFS-Anwendung (CORPIT-Ticket)
* Historienspeicher (PostgreSQL) und täglicher TiDi-Sammler
* Rollenmodell für Mitarbeitende, Head of CS und weitere Abteilungen
* Git-Hosting und CI
* Offene Fragen an das TiDi-Team (Erstantwortzeit, Definition „geschlossen“ und „Eingang“, Online-Messung, Testdaten)

Details zur weiteren Planung: Jira-Epic „netcup Analytics Cockpit – unabhängige Auswertungsplattform“.
