# Konzept: Einstellungen im Analytics Cockpit

## 1. Einordnung & Recherche (BI-Werkzeuge)

Für ein professionelles BI- und Analytics-Werkzeug (Nachfolger von eazyBI) trennen etablierte Plattformen wie **eazyBI**, **Metabase**, **Apache Superset**, **Power BI**, **Tableau**, **Grafana** und **Looker** strikt zwischen zwei Ebenen:

1. **Persönliche Einstellungen (alle angemeldeten Benutzer):** Profil/Konto, Sprache, Farbschema (Hell/Dunkel), regionale Formate (Zeitzone, Zahlen/Datum, Wochenbeginn), persönliche Ansichts- und Zeitraum-Vorgaben, Standard-Startseite bzw. Standard-Dashboard, eigene Benachrichtigungen/Abos sowie eigene Zugriffstokens (PATs). Nutzer-Präferenzen übersteuern dabei globale Vorgaben (z. B. Grafana, Metabase, Tableau).
2. **Administration (nur Admins):** Systemstatus, Branding und Corporate Design, Benutzer, Teams und Rollen, Anmeldung/SSO (OIDC/SAML/ADFS), Datenquellen und Aktualisierungspläne, KI/LLM-Konfiguration, zentrale Token-Verwaltung, Audit-Log, Datenaufbewahrung, Benachrichtigungskanäle, Suche, Automatisierungen, Backup/Export/Import sowie API-/Systeminformationen.

Die bisherige Einstellungsseite war an ein allgemeines App-Template angelehnt: Es gab einen harten Umschalter zwischen „Benutzer-Einstellungen“ (nur Sprache) und einer siebenteiligen Admin-Sidebar, in der Datenquellen fehlten, Branding und Design getrennt waren und Anmeldung/SSO nicht vorkam.

## 2. Neue Struktur & Zuordnung

Die Navigation folgt einer klaren Zweiteilung in einer gemeinsamen Sidebar ohne Modus-Wechsel:

- **Persönlich** sehen alle Benutzer.
- **Administration** sehen ausschließlich Admins (`isAdmin`). Reguläre Benutzer sehen weder die Gruppen noch die Einträge; auch direkte Hash-Links (z. B. `#users` oder `#overview`) zeigen ihnen keinen Admin-Abschnitt, sondern leiten auf den Standard-Bereich (`#profile`) zurück.
- Die Zuordnung (`Abschnitt → Gruppe → nur Admin`) liegt zentral an einer Stelle in `src/components/settings/registry.ts`.

### Persönliche Einstellungen (alle Benutzer)

| Abschnitt | Gruppe | Inhalt | Status |
| --- | --- | --- | --- |
| **Profil & Konto** (`#profile`) | Persönlich | Name, E-Mail, globale Rolle, Team-Mitgliedschaften und Rollen je Team (aus der aktiven Sitzung, z. B. für Benutzer „User“), Hinweis auf SSO/lokale Verwaltung | **Neu umgesetzt** (lesend aus Session) |
| **Darstellung & Ansichten** (`#appearance`) | Persönlich | Sprache (`NEXT_LOCALE`), Farbschema Hell/Dunkel (`cockpit-theme`), Standard-Zeitraum auf der Startseite (`cockpit-default-range`), Standard-Ansicht für Dashboards inkl. Kachel-Vorschau (`cockpit-dashboards-view` / `cockpit-dashboards-preview`) und Berichte (`cockpit-reports-view`); *Standard-Startseite / Standard-Dashboard* als Platzhalter | **Bestehend + neu umgesetzt** (Client-Präferenzen ohne Server-Änderung); Standard-Dashboard: **Platzhalter („Folgt“)** |
| **Region & Formate** (`#regional`) | Persönlich | Zeitzone, Zahlen- und Datumsformat, Wochenbeginn (zeigt aktuell feste Systemwerte `Europe/Berlin`, `de-DE`, Montag/ISO-KW an) | **Platzhalter („Folgt“)** |
| **Benachrichtigungen & Abos** (`#myNotifications`) | Persönlich | Persönliche Berichts-Abos (täglich/wöchentlich) und Hinweise bei Handlungsbedarf | **Platzhalter („Folgt“)** |
| **Eigene Zugriffstokens** (`#myTokens`) | Persönlich | Selbstverwaltung persönlicher API-/MCP-Tokens (derzeit zentral durch Admins verwaltet) | **Platzhalter („Folgt“)** |

### Administration (nur Admins)

| Abschnitt | Gruppe | Inhalt | Status |
| --- | --- | --- | --- |
| **Systemstatus** (`#overview`) | Überblick | Kennzahlen (Benutzer, Teams, Snapshots, Datenquellen, Report-Läufe), RAM/CPU/Betriebszeit, Abhängigkeiten (DB, KI), Meldungen, Versionen | **Bestehend** |
| **Branding** (`#basics`) | Erscheinungsbild | Whitelabel-Name, Untertitel, Beschreibung, Logo-Pfad | **Bestehend** |
| **Design & Farben** (`#theme`) | Erscheinungsbild | Corporate Design (`netcup` / `Anexia`) und anpassbare Markenfarben (Hell & Dunkel) | **Bestehend** |
| **Benutzer** (`#users`) | Zugriff & Identität | Benutzerliste, globale Rolle, Rollen je Team, Aktiv-Switch, Passwort setzen, Anlegen/Löschen | **Bestehend** |
| **Teams & Hierarchie** (`#teams`) | Zugriff & Identität | Teams & Subteams, Parent-Zuordnung, Umbenennen, Anlegen/Löschen | **Bestehend** |
| **Anmeldung & SSO** (`#auth`) | Zugriff & Identität | OIDC/ADFS/Entra-ID-Anbindung, Gruppen-Mapping, Session-Dauer, lokale Anmelderegeln (aktuell per Umgebungsvariablen) | **Neu · Platzhalter („Folgt“)** |
| **Zugriffstokens** (`#tokens`) | Zugriff & Identität | Zentrale Erstellung, Scopes, Ablaufdatum und Widerruf von PATs für API v1 & MCP | **Bestehend** |
| **Datenquellen** (`#sources`) | Daten & KI | Angebundene Quellsysteme (TiDi, API, MCP, Jira, CSV/Excel), Import anstoßen, Bearbeiten, Neuanlage, Sprung zu Source Data (`/data`) | **Bestehend** (jetzt wieder direkt erreichbar) |
| **KI & Modelle** (`#ai`) | Daten & KI | LLM-Anbieter, verschlüsselte API-Keys, Zuordnung Aufgabe → Modell | **Bestehend** |
| **Zeitpläne & Automatisierungen** (`#automations`) | Daten & KI | Automatische Quellen-Importe, Report-Scheduler und geplanter Versand | **Bestehend · Platzhalter („Folgt“)** |
| **Audit-Log** (`#audit`) | Betrieb & Sicherheit | Durchsuchbares Protokoll für Anmeldungen, Fragen, Admin-Änderungen und Exporte | **Bestehend · Platzhalter („Folgt“)** |
| **Aufbewahrung** (`#versionRetention`) | Betrieb & Sicherheit | Aufbewahrungsfristen und automatische Bereinigung alter Snapshots und Report-Läufe | **Bestehend · Platzhalter („Folgt“)** |
| **Benachrichtigungskanäle** (`#notifications`) | Betrieb & Sicherheit | Systemweite Versandkanäle (E-Mail/SMTP, Chat-Webhooks) für Alarme und Abos | **Bestehend · Platzhalter („Folgt“)** |
| **Suche** (`#search`) | Betrieb & Sicherheit | Suchindex und Suchumfang über Berichte, Dashboards und Cubes | **Bestehend · Platzhalter („Folgt“)** |
| **Backup, Export & Import** (`#backup`) | Betrieb & Sicherheit | Vollständiger Export und Import von Konfiguration, Benutzern, Berichten und Kennzahlverlauf (bisher getrennt in Export/Import; `#backupExport`/`#backupImport` bleiben als Aliase gültig) | **Zusammengeführt · Platzhalter („Folgt“)** |
| **API & MCP** (`#dev`) | System & Entwickler | OpenAPI/Swagger-UI (`/api/v1/docs`), OpenAPI-Spec (`/api/v1/openapi.json`), MCP-Endpunkt (`/mcp`) | **Bestehend** |
| **Über** (`#about`) | System & Entwickler | Produktinfo, Version, Instanzstart, Technik-Stack, Quellcode-/Doku-Links, Lizenzen | **Bestehend** |

## 3. Was bewusst fehlt

Einige Einstellungen aus großen Cloud-BI-Suiten (Power BI, Tableau, Looker, Superset) sind für das interne Analytics Cockpit bewusst **nicht** vorgesehen:

- **Abrechnung, Lizenzen & Mandanten (Billing / Multi-Tenancy):** Das Cockpit läuft als interne Einzelinstanz im Docker-Container ohne kostenpflichtige Nutzerkontingente oder Mandantentrennung.
- **Öffentliches Embedding & anonyme Freigaben:** Alle Daten unterliegen der internen Team- und Rollenprüfung (`getUser()` / Betriebsrat / Datenschutz); anonyme Links oder Iframe-Einbettung nach außen sind ausgeschlossen.
- **Direkte SQL-Konsole / Feature-Flags per UI:** Abfragen laufen ausschließlich über die deklarative Cube-Engine (kein freies SQL, kein serverseitiges Custom-JS pro Feld); Infrastruktur- und Sicherheits-Flags bleiben bewusst in der Umgebungskonfiguration (`src/lib/config.ts`).
- **Mitarbeiter-Rankings oder feingranulare Einzel-Tracking-Schalter:** Personenbezogene Kennzahlen unterliegen der Betriebsvereinbarung (§ 87 Abs. 1 Nr. 6 BetrVG) und den festen Rollenregeln (`src/lib/roles.ts`).
- **Selbstregistrierung & E-Mail-Verifizierung:** Konten kommen zentral über ADFS/Entra ID (OIDC) oder Admin-Anlage.
