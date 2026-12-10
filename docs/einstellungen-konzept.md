# Konzept: Einstellungen im Analytics Cockpit

## 1. Grundprinzip

Die Einstellungsseite (`/settings`) bildet ausschließlich **tatsächlich funktionale und für den Betrieb des Analytics Cockpits relevante** Einstellungen ab. Platzhalter ohne Funktion und ungenutzte Optionen aus früheren Templates wurden entfernt.

Die Navigation trennt strikt zwischen zwei Ebenen in einer gemeinsamen Seitenleiste (auf schmalen Bildschirmen als aufklappbares Auswahlmenü):

- **Persönlich** sehen alle angemeldeten Benutzer.
- **Administration** sehen ausschließlich Admins (`isAdmin`). Reguläre Benutzer sehen weder die Gruppen noch die Einträge; auch direkte Hash-Links auf Admin-Abschnitte (z. B. `#users` oder `#overview`) fallen über `resolveSection` auf `#profile` zurück. Serverseitig prüfen alle `/api/admin/*`-Routen zusätzlich eigenständig auf Admin-Rechte.
- Die Zuordnung (`Abschnitt → Gruppe → nur Admin`) sowie die Weiterleitung alter Hash-Links (`LEGACY_SECTION_ALIASES`) liegen zentral in `src/components/settings/registry.ts`.

## 2. Aktuelle Struktur (10 Abschnitte)

### Persönlich (alle Benutzer)

| Abschnitt | Hash | Inhalt |
| --- | --- | --- |
| **Profil & Konto** | `#profile` | Kontodaten (Name, E-Mail, Anmeldung SSO/lokal), globale Rolle und Team-Mitgliedschaften inkl. Rollen je Team (lesend aus aktiver Sitzung) |
| **Darstellung & Ansichten** | `#appearance` | Sprache (`NEXT_LOCALE`), Farbschema Hell/Dunkel (`cockpit-theme`), Standard-Zeitraum auf der Startseite (`cockpit-default-range`), Standard-Ansicht für Dashboards inkl. Kachel-Vorschau (`cockpit-dashboards-view` / `cockpit-dashboards-preview`) und Berichte (`cockpit-reports-view`) |

### Administration (nur Admins)

| Gruppe | Abschnitt | Hash | Inhalt |
| --- | --- | --- | --- |
| **Instanz** | **Systemstatus** | `#overview` | Kennzahlen (Benutzer, Teams, Snapshots, Datenquellen, Report-Läufe), RAM/CPU/Betriebszeit, Abhängigkeiten (Datenbank, KI), Statusmeldungen und installierte Versionen |
| **Instanz** | **Branding & Design** | `#branding` | Corporate Design (`netcup` / `Anexia`), Whitelabel-Identität (Produktname, Beschreibung, Logo-Pfad; der nicht mehr angezeigte Untertitel wurde entfernt) und Markenfarben für Hell/Dunkel |
| **Instanz** | **Info & Version** | `#about` | Instanz-Informationen, Laufzeit, Quellcode-/Doku-Links, Technik-Stack und Open-Source-Lizenzen |
| **Zugriff** | **Benutzer** | `#users` | Lokale Benutzerkonten, globale Rollen, Team-Mitgliedschaften je Team, Aktiv-Switch, Passwort setzen, Anlegen/Löschen |
| **Zugriff** | **Teams** | `#teams` | Teams & Subteams als Hierarchie, Parent-Zuordnung, Umbenennen, Anlegen/Löschen |
| **Zugriff** | **API & Zugriffstokens** | `#tokens` | Persönliche Zugriffstokens (PAT) mit Scopes, Ablaufdatum und Widerruf sowie direkter Zugang zu OpenAPI/Swagger-UI (`/api/v1/docs`), OpenAPI-Spec (`/api/v1/openapi.json`) und MCP-Endpunkt (`/mcp`) |
| **Daten & KI** | **Datenquellen** | `#sources` | Angebundene Quellsysteme verwalten, Import anstoßen, Bearbeiten, Neuanlage und Sprung zu Source Data (`/data`) |
| **Daten & KI** | **KI & Modelle** | `#ai` | LLM-Anbieter (API-Keys AES-256-GCM-verschlüsselt) und Modell-Zuordnung für das Fragefeld (`chat`) |

## 3. Zusammenlegungen, Entferntes & Legacy-Aliase

Um das Menü schlank, ohne Platzhalter und ohne interne Scrollbalken auf Desktop-Ansichten zu halten, wurden folgende frühere Abschnitte entfernt oder zusammengeführt (`LEGACY_SECTION_ALIASES` fängt alte Links sauber ab):

- **Zusammengelegt:**
  - `#basics` (Branding) + `#theme` (Design & Farben) → **`#branding` (Branding & Design)**. Das wirkungslose Feld „Untertitel“ entfällt in der UI.
  - `#dev` (API & MCP, ohne eigene Einstellungen) → **`#tokens` (API & Zugriffstokens)** als kompakte Schnittstellen-Karte direkt unterhalb der Token-Verwaltung.
- **Innerhalb bestehender Abschnitte bereinigt:**
  - `#appearance`: Platzhalter-Karte „Startseite & Standard-Dashboard (Folgt)“ entfernt.
  - `#ai`: Ungenutzte Aufgaben-Zuordnungen (`image`, `embeddings`, `speech`) entfernt; nur das aktive Fragefeld (`chat`) bleibt konfigurierbar.
- **Platzhalter ohne Funktion entfernt:**
  - Persönlich: `#regional` (`→ #appearance`), `#myNotifications` (`→ #profile`), `#myTokens` (`→ #tokens`, für Nicht-Admins automatisch `#profile`).
  - Administration: `#auth` (`→ #users`, per Umgebungsvariablen konfiguriert), `#automations` (`→ #sources`, Import-Zeitpläne liegen direkt an der jeweiligen Datenquelle), `#audit`, `#versionRetention`, `#notifications`, `#search`, `#backup` / `#backupExport` / `#backupImport` (`→ #overview`).

## 4. Was bewusst nicht in den Einstellungen liegt

- **Abrechnung, Lizenzen & Mandanten:** Interne Einzelinstanz im Docker-Container.
- **Öffentliches Embedding & anonyme Freigaben:** Alle Daten unterliegen der serverseitigen Team- und Rollenprüfung (`getUser()`).
- **Direkte SQL-Konsole oder Infrastruktur-Flags in der UI:** Abfragen laufen ausschließlich deklarativ über die Cube-Engine; Sicherheits- und Auth-Parameter bleiben in Umgebungsvariablen (`src/lib/config.ts`).
- **Selbstregistrierung & Mitarbeiter-Rankings:** Konten stammen aus OIDC oder Admin-Anlage; personenbezogene Kennzahlen folgen der Betriebsvereinbarung (§ 87 Abs. 1 Nr. 6 BetrVG).
