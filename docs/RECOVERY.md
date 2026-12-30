# Betriebsanleitung für Migration und Wiederherstellung

Die Befehle laufen aus dem Projektverzeichnis eines vollständigen Checkouts mit `npm ci`. Sie laden dieselbe Konfiguration wie der Worker. In der schlanken Next.js-Runtime fehlen die TypeScript-Werkzeuge. Für die Wiederherstellung den passenden Git-Commit, die Konfiguration, das Schlüsselmaterial und die Datensicherung getrennt aufbewahren.

**Wartungsfenster einplanen.** Webanwendung, Worker, Cronjobs und sonstige Schreiber vor Sicherung, Migration und Restore anhalten. PostgreSQL liefert einen konsistenten Lesestand. Dateisystem und ClickHouse haben keine gemeinsame Transaktion mit PostgreSQL. Vor dem Start die Zielpfade, Datenbanknamen und den freien Platz für Daten, Staging und Sicherung prüfen.

## 1. Sichern

```sh
npm run backup -- create --out /protected/cockpit-001
npm run backup -- verify /protected/cockpit-001
```

Der Zielordner muss neu sein. Ohne `--out` entsteht ein Verzeichnis unter `backups/`. Ein Abbruch hinterlässt möglicherweise ein unvollständiges Verzeichnis. Nur nach Exitcode 0 und erfolgreicher Prüfung archivieren. Sicherung samt Manifest verschlüsselt, zugriffsbeschränkt und getrennt vom Anwendungshost lagern. Einen Wiederherstellungstest auf einer isolierten Instanz durchführen.

| Bereich | Gesicherter Umfang |
|---|---|
| Dateien | JSON-Originale der Quellen samt Zeilen, Connector-Konfigurationen und ID-Zähler, Cubes, Dashboard-Layouts, persönliche Startseiten, Spaces, Reports samt Revisionen, Ordner, Einstellungen unter `SETTINGS_DIR` (`design.json`, `brand.json`, `theme.json`, `ai.json`, `audit.json`), Sync-Jobs und -Läufe, datierte und aktuelle Snapshots beider Supportteams. Auch im DB-Modus werden die lokalen Dateien mitgesichert. |
| PostgreSQL | 19 Anwendungstabellen inklusive Konten, Mitgliedschaften, Token-Hashes, Einstellungen, Metadaten, Reports, Historie, vollständiger Queue und Governance-Audit-Log (`audit_logs`). Gzip-JSONL pro Tabelle mit Sequenzständen. Das Schema und die Migrationstabelle stellt `db:migrate` bereit. |
| ClickHouse | Verwaltete Bronze-Tabellen mit gespeichertem ClickHouse-Verweis, sortiert nach `_row_ord`. Bei fehlender Tabelle, abweichender Zeilenzahl oder Lesefehler bricht das Backup ab. Inline-Zeilen bleiben im Quelldatensatz. Silver, SQL-Views und Caches werden bei Bedarf neu erzeugt. |

Keine Sicherung externer Kundentabellen, der Daten in TiDi/Jira, fremder PostgreSQL-Objekte, der Infrastruktur, von Git-Dateien oder von Umgebungsvariablen. Native Datenbanksicherungen und externe Quellen weiterhin separat sichern. V1-Exporte enthalten zu wenige Informationen für eine vollständige Wiederherstellung. Originale behalten und mit der neuen CLI ein V2-Bundle erzeugen. Falls nur V1 vorliegt, die fehlenden Daten aus separaten Sicherungen rekonstruieren.

**Vertraulichkeit.** Das Bundle ist selbst nicht verschlüsselt. Es kann personenbezogene Daten, Passwort- und Token-Hashes sowie bereits verschlüsselte Verbindungsdaten enthalten. Für die Schlüsselprüfung wird ein verschlüsselter Prüfwert gespeichert. `SECRETS_ENCRYPTION_KEY` bzw. den beim Export wirksamen `SESSION_SECRET` separat sichern. SHA-256 erkennt Übertragungsfehler. Nur Bundles aus vertrauenswürdiger Herkunft verwenden, da die Prüfsummendatei selbst nicht signiert ist.

## 2. JSON-Projekt nach PostgreSQL übernehmen

1. Im bisherigen Dateimodus ohne `DATABASE_URL` sichern und prüfen. Bei bereits vorhandener Zieldatenbank diese zusätzlich sichern.
2. Dieselben Datenverzeichnisse und Schlüssel beibehalten, `DATABASE_URL` auf das Ziel setzen. Verwaltete ClickHouse-Tabellen müssen weiterhin erreichbar sein.
3. Im Wartungsfenster die nachfolgenden Befehle nacheinander ausführen. Nach dem Probelauf Dateizahl und geplante Tabellenänderungen prüfen.

```sh
npm run db:migrate
npm run db:import-project -- --dry-run
npm run db:import-project -- --confirm
npm run db:import-project -- --dry-run
```

Der Probelauf ist der Standard. Er benötigt Schreibrechte, nimmt Tabellensperren, führt die Inserts inklusive Constraints aus und rollt die Transaktion einschließlich Sequenzänderungen zurück. Bei Erfolg soll der letzte Probelauf ein leeres `inserted` liefern. Identische Zeilen werden übersprungen. Konflikte, ungültige Daten oder fehlende Quellen, Report-Ordner bzw. Dashboard-Spaces stoppen die gesamte Übernahme. Konflikte vor einem erneuten Versuch an einer Kopie fachlich abgleichen. Es gibt keinen erzwungenen Überschreibmodus.

Das Werkzeug liest insbesondere `DATA_MODEL_DIR`, `REPORT_DEFINITIONS_DIR`, `DASHBOARDS_DIR`, `REPORTS_DIR`, `SETTINGS_DIR/{design,brand,theme,ai,audit}.json` (`design.json`, `brand.json`, `theme.json`, `ai.json` → `settings`, `audit.json` → `audit_logs`), `data/data-sources` und die benachbarten Ordner- und Space-Dateien. Die Originaldateien bleiben erhalten. Persönliche Startseiten verbleiben auf dem Dateisystem. Externe Besitzer-Subjects bleiben erhalten, ohne Konten oder Rechte anzulegen. Eigene Team-Keys in Reports ersetzen keine Teamzuordnung im Login. Der ältere Befehl `db:import` ist nur für die zwei neuesten Team-Snapshots gedacht.

Vor Freigabe mit einem berechtigten und einem unberechtigten Konto prüfen. Bei Abbruch vor Wiederaufnahme des Betriebs kann die bisherige Dateikonfiguration mit dem unveränderten Datenstand wieder verwendet werden. Bereits in PostgreSQL erfolgte neue Änderungen würden beim Zurückschalten fehlen.

## 3. Wiederherstellen

Eine **leere, isolierte Instanz** im ursprünglichen Speichermodus bereitstellen. Keine produktiven Connectoren starten. Dateipfade müssen leer sein. Für PostgreSQL eine neue Datenbank mit den Migrationen desselben Commits vorbereiten. Für ClickHouse eine leere Datenbank mit demselben Namen auf einem separaten Server verwenden. Produktionszugänge und externe Datenbankziele vorab prüfen.

```sh
# Nur im PostgreSQL-Modus
npm run db:migrate
# In beiden Modi
npm run backup -- verify /protected/cockpit-001
npm run backup -- restore /protected/cockpit-001 --confirm
```

`verify` kontrolliert Manifest, Inventar, Dateigrößen, Schlüssel, SHA-256 und komprimierte Datenströme. `restore` prüft erneut, verweigert bereits belegte Ziele und liest Dateien und Tabellen zur Inhaltsprüfung zurück. Nur die drei unveränderten Seed-Teams dürfen vorab in der Zieldatenbank stehen. Bei Fehlern wird die PostgreSQL-Transaktion zurückgesetzt. Bereits veröffentlichte Dateien oder Bronze-Tabellen können verbleiben. **Eine fehlgeschlagene Zielinstanz nicht in Betrieb nehmen.** Mit frischen Zielen wiederholen.

Anschließend mindestens einen bekannten Report und ein Dashboard mit Referenzwerten vergleichen, Ordner- und Eigentümerrechte prüfen, Connector-Verbindungen kontrollieren und den Stand der Queue prüfen. Wiederhergestellte Tokens und Jobs entsprechen dem Sicherungszeitpunkt. Vor dem Wiederanlauf seither widerrufene Zugänge erneut sperren und unerwünschte Jobs klären. Erst dann Anwendung und Worker freigeben.

## 4. Wiederherstellung automatisiert testen

- `npm run db:smoke` führt alle SQL-Dateien mit eingebettetem PostgreSQL aus.
- `npm run recovery:check` nutzt temporäre JSON-Stores, prüft die Dateiinhalte, die Auswertung einer Dashboard-Kachel sowie die Zugriffsregeln und provoziert Prüfsummen- und Zielfehler.
- `npm run recovery:integration` benötigt explizit gesetzte Prozessvariablen wie in [der CI-Konfiguration](../.github/workflows/reliability.yml). Beide Datenbanken müssen lokal unter `cockpit_recovery_test` laufen. Der Test erzeugt und entfernt eigene zufällig benannte Schemas und eine Bronze-Tabelle. Er prüft das Upgrade von 0001, Probelauf, Konflikt-Rollback, Wiederholung, Export und vollständigen Restore. Keine produktiven Zugangsdaten verwenden.
