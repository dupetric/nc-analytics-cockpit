# Datenmodell und Report-Baukasten

Stand: 11.12.2026. Beschreibt, wie Auswertungen im Cockpit entstehen. Im Moment gibt es Beispieldaten, hochgeladene CSV-Dateien und angebundene API-Quellen.

## Die Kette in einem Bild

```
Quelle              Zuordnung              Cube                    Abfrage           Darstellung
flache Tabelle  ─▶  Spalte → Dimension,  ─▶  Dimensionen und    ─▶  Kennzahlen,   ─▶  Tabelle, Diagramme,
(Zeilen, Spalten)   Kennzahl, Datum, Team    Kennzahlen             Zeilen, Spalten,  Kennzahl-Kacheln
                                                                    Filter
```

Jede Stufe kennt nur die Stufe davor. In der Oberfläche zeigt die Seite **Datenmodell** (`/data`) die ersten drei Stufen, der **Report-Baukasten** die letzten beiden. Der Baukasten und jeder Report nennen die Quelle und verlinken auf die Zuordnung.

## 1. Quelle

Eine Quelle ist eine flache Tabelle: eine Zeile pro Vorgang, benannte Spalten.

| Quelle | Wo |
|---|---|
| **Beispiel-Tickets** | `sampleRows()` in `src/lib/cube/dataset.ts`: eine Zeile pro Ticket, 16 Wochen, zwei Teams, erfundene Namen, bei jedem Lauf gleich |
| **CSV-Datei** | von Admins unter „Datenmodell → Cube aus CSV“ hochgeladen, gespeichert in `DATA_MODEL_DIR/sources` |

Eine angebundene Quelle (Historienspeicher, Ticketsystem) wird später eine weitere Tabelle in `src/lib/cube/definition-store.ts` (`loadSourceTable`). Sonst ändert sich nichts.

## 2. Zuordnung (`src/lib/cube/definition.ts`)

Für jede Spalte wird festgelegt, was sie ist:

| Verwendung | Wirkung |
|---|---|
| **Dimension** | Merkmal zum Aufteilen und Filtern. Option „Personenbezogen“: der Cube ist dann nur für Teamleads, Leitung und Admins sichtbar |
| **Kennzahl** | Zahl mit Zusammenfassung (Summe, Durchschnitt, Minimum, Maximum) oder eindeutige Anzahl (`distinctCount` auf Textspalten), Einheit und – bei Zeitreihen – dem Datum, nach dem sie gebucht wird |
| **Datum** | erzeugt die Zeitdimension `Time` mit den Hierarchien `default` (Jahr → Quartal → Monat → Tag), `weekly` (ISO-Jahr → ISO-Woche → Tag), `weekday` (Wochentag) und `legacy_week` (Bestands-KW). Mit „Ereignisse zählen“ entsteht eine Kennzahl, z. B. „Eingang“ aus dem Eingangsdatum |
| **Team** | wird zur Dimension „Team“, nach der aufgeteilt und gefiltert wird |
| **Ignorieren** | Spalte wird nicht verwendet |

Dazu kommen pro Cube:

- **Welche Zeilen zählen:** alle, oder nur Zeilen, in denen eine Spalte leer, gefüllt oder gleich einem Wert ist (Ticketbestand = Zeilen ohne Abschlussdatum).
- **Zeilen zählen als Kennzahl:** für Cubes ohne Datum (z. B. „Aktive Tickets“).
- **Berechnete Kennzahlen:** Formel aus anderen Kennzahlen mit `+ - * /`, Klammern, unärem `+/-`, Vergleichen (`= <> < <= > >=`), Logik (`and`/`or`/`not`) und sicheren Funktionen (`if`, `isEmpty`, `abs`, `min`, `max`, `round`, `floor`, `ceil`, `coalesce`, `nonzero`, `clamp`, `tuple`, `prevPeriod`, `shift`, `parent`, `cumulative`, `movingAvg`), z. B. `wiedereroeffnet / geschlossen * 100`. Sie werden nach dem Zusammenfassen im Zellkontext ausgewertet, nie als Durchschnitt von Quoten. Optional kann eine Formatierung (`durationHm`, `date`, `%`, …) angegeben werden.
- **Eigenschaften von Dimensionswerten (Properties):** Spalten mit `propertyOf` hängen fachliche Attribute an die Mitglieder einer Dimension (z. B. Kategorie oder SLA-Ziel je Queue). Darüber hinaus können Autoren im Report eigene Beschriftungen (`memberLabels`, Captions/Aliase) je Mitglied vergeben, während der darunterliegende Schlüssel stabil bleibt.

So werden aus Zeilen Zahlen: Hat ein Cube Datumsspalten, ist jedes Datum einer Zeile ein Ereignis an diesem Tag. Ein Ticket zählt also am Eingangstag bei „Eingang“ und am Abschlusstag bei „Geschlossen“. Die Lösungszeit wird nach dem Abschlussdatum gebucht.

Beim Hochladen einer CSV-Datei schlägt das Cockpit eine Zuordnung vor (`suggestMapping`). Der Admin prüft sie und speichert.

## 3. Cubes

Die drei mitgelieferten Cubes sind normale Zuordnungen auf die Beispiel-Tickets (`src/lib/cube/builtin.ts`), nur schreibgeschützt:

| Cube | Zeilen | Kennzahlen |
|---|---|---|
| **Ticketfluss** (`eingang`) | alle Tickets, als Ereignisse über die Zeit | Eingang, Geschlossen, Wiedereröffnet, Saldo, Schließquote, Reopen-Quote, Ø Erstantwortzeit, Ø Lösungszeit |
| **Ticketbestand** (`tickets`) | Tickets ohne Abschlussdatum | Aktive Tickets, Ø Alter, Ältestes Ticket |
| **Bearbeitung je Person** (`mitarbeiter`) | zugewiesene Tickets, personenbezogen | Geschlossen, Wiedereröffnet, Reopen-Quote, Ø Erstantwortzeit, Ø Lösungszeit |

Eigene Cubes liegen in `DATA_MODEL_DIR/cubes`. Schlüssel von Cubes, Dimensionen und Kennzahlen stehen in gespeicherten Reports und ändern sich nie; der Name ist frei änderbar.

## 4. Abfrage und Engine (`query.ts`, `upgrade.ts`, `fact-index.ts`, `engine.ts`)

Eine Abfrage ist ein geprüftes JSON-Objekt – entweder im Bestandsformat **v1** (ohne `"v"`) oder im erweiterten OLAP-Format **v2** (`"v": 2`). Beide laufen über `prepareCubeQuery` und `upgradeQuery` durch **eine** modulare Engine-Pipeline (`axes.ts` → `eval-cell.ts` → `postprocess.ts`):

```json
{ "v": 2, "measures": ["eingang", "schliessquote"],
  "rows": [{ "dim": "Time" }], "columns": [{ "dim": "Prioritaet" }, { "dim": "Measures" }],
  "dimensions": { "Time": { "hierarchy": "default", "mode": "all", "expanded": ["__ALL__", "Jahr:2026"] } },
  "totals": { "rows": true, "columns": true } }
```

- **Limits (`CUBE_LIMITS` / `CUBE_LIMITS.v2`)**: in v2 bis zu 12 Kennzahlen, 4 Dimensionen je Achse (`rows` & `columns`, max. 8 platzierte Dimensionen), 80 Spaltentupel, 40.000 Zellen, 8 Seitenfilter, 8 Zeilenfilter (Zahlen- und ReDoS-gesicherte Textfilter `matches`/`notMatches`), Top/Bottom N mit optionaler `"All others"`-Sammelzeile, 12 `Add calculated`-Spalten (`pctOfTotal`, `cumulative`, `prev*`, `monthAgo*`, `yearAgo*`, `statAvg`/`Median`/`Min`/`Max`, `linearTrend`, `emptyAsZero`), 16 berechnete Kennzahlen (`calc_*`, max. AST-Tiefe 16, max. 50.000 Tupel-Zugriffe), 16 berechnete Mitglieder (`cm_*`) und bedingte Zellformatierungen (`cellFormats` über Theme-Tokens). Bestands-v1-Abfragen behalten ihre bisherigen Grenzen und Ergebnisse bytegenau (`golden:v1`).
- **Spaltenbasierter Fakten- & Hierarchie-Index (`fact-index.ts`, `live-facts.ts`)**: speichert Dimensionswerte als Dictionary-kodierte `Int32Array`s mit CSR-invertiertem Index, baut Hierarchiebäume ab `All` (`__ALL__`) inkl. explizitem `(none)`-Zweig (`__NONE__`) für fehlende Werte und unterstützt `distinctCount`.
- **`Measures` als Dimension**: standardmäßig auf `columns`, aber frei auf `rows` oder `pages` verschiebbar – auch an beliebiger Position mehrdimensionaler Spaltenachsen.
- **Zeit & relative Zeiträume (`time.ts`)**: getrennte Hierarchien `default` (Kalenderjahr/Quartal/Monat/Tag), `weekly` (ISO-Jahr/ISO-Woche/Tag ohne Monatskreuzung) und `weekday`; 9 relative Zeit-Presets (`current_month`, `last_30_days`, `last_4_weeks`, …) sowie strukturierte `timeFilter` (exakt und relativ).
- **Berechnete Mitglieder (`member-expr.ts`)**: als **Aggregat** über Rohfakten oder **Formel** über `[Mitglied]` und `[ALL]` – wirksam auf Achsen **und** in Seitenfiltern, ohne Totals zu verfälschen.
- **Hierarchien & Drill-Navigation (`hierarchy.ts`)**: in v2 In-place-Expand/Collapse (`toggleExpand`, `expandAll`, `collapseAll`), `drillIntoLevel` (alle selektierten Mitglieder auf eine Ebene drillen), `drillDown`, `drillUp` und `drillAcross` (erhält `Measures`). v1-Drill-Verhalten bleibt unverändert.
- **Drill-through (`drillthrough.ts`, `POST /api/cubes/drillthrough`)**: unterstützt v1 und v2 (mehrdimensionale Zeilen/Spalten, `timeFilter`, `(none)`, relative Zeitmitglieder, `Measures` auf jeder Achse, `distinctCount`) strikt hinter `cubeScope`; `ignore`-Spalten verlassen den Server nie.
- **eazyBI-Auswertungsreihenfolge & deduplizierte Totals**: Seitenfilter & `timeFilter` (inkl. kaskadierender Nonempty-Optionen über `GET`/`POST /api/cubes/[cubeId]/members`) → Achsen & Nonempty → Zellkontext & Zeilen-/Textfilter → `hideEmpty` (Zeilen/Spalten nach Formelauswertung) → Top/Bottom N (+ `"All others"`), Sortierung, Limit → `Add calculated` auf sichtbaren Zeilen → deduplizierte Totals (auch bei aufgeklappten Eltern+Kindern kein Doppelzählen, volle Formel-Neuauswertung) → bedingte `cellFormats`.
- die Abfrage läuft immer auf dem Server mit den Rechten der Person, die den Report ansieht (`resolve.ts`); alte Reports mit MDX-Text (`SELECT … FROM [cube]`) laufen unverändert weiter.

### Ergebnis als Tabelle (`table.ts`, `CubeView.tsx`, `csv.ts`)

Das Ergebnis der Engine nennt die Felder auf seinen Achsen selbst (`rowFields`, `columnField`, in v2 zusätzlich `columnFields` und `measuresAxis`). Bei Einzelebenen-Auswahl und allen v1-Reports gilt weiterhin: Jedes Feld heißt wie die gewählte Ebene („Firstname“, „Monat“, „Depositpaid“); enthält eine aufgeklappte v2-Hierarchiespalte gemischte Ebenen, trägt sie den Namen der logischen Dimension („Time“, „Person“).

Den Aufbau der Tabelle berechnet `cubeTable`: v1 behält sein bisheriges 1- bzw. 3-zeiliges Raster unverändert; v2 erzeugt N-stufige Spaltengruppen (auch für `Measures` an beliebiger Spaltenposition, auf Zeilen oder auf Seiten), Einrückung und `+`/`−`-Metadaten (`dim`, `depth`, `path`, `expandable`, `expanded`), die `"All others"`-Zeile, bedingte Zellformatierungen über CSS-Tokens (`color-mix`, kein Hex) sowie `formatCellValue` (`durationHm`, `date`, …). `CubeTable` zeichnet nur dieses Layout (mit optionalem `onToggleExpand`), `resultCsv` schreibt es flach (inkl. Einrückung nach Hierarchietiefe).

## 5. Report

Ein Report aus dem Baukasten ist genau eine Auswertung, gespeichert als ein Baustein:

```
<QueryCube cube="tickets" spec='{"measures":["offene"],"rows":["Queue"]}' chart="bar" title="…" />
```

Entwürfe speichern sich selbst; ein veröffentlichter Report ändert sich erst mit „Änderungen veröffentlichen“. Reports mit mehreren Bausteinen oder freiem Text bleiben im Reiter „Quelltext“.

## Team

Ein Report hat keine eigene Team-Auswahl. Welche Teams er zeigt, legt die Person fest, die ihn baut: als Filter auf die Dimension „Team“, oder als Aufteilung nach Team. Ohne Filter zeigt er alle Teams.

Der Server schränkt nur ein, was jemand überhaupt sehen darf: Personenbezogene Cubes liefern Teamleads und Leitung nur die Zeilen der Teams, in denen sie dieses Recht haben; Admins sehen alle.

## Rechte

| Wer | Darf |
|---|---|
| alle Angemeldeten | Datenmodell und Zuordnungen lesen |
| Admin | Cubes anlegen, Zuordnung ändern, löschen; Vorschau der Quellzeilen sehen |
| Berichts-Editor | Reports im eigenen Team bauen und veröffentlichen |
| Teamlead, Leitung, Admin | personenbezogene Cubes abfragen |

## Offen

- Speicherung in PostgreSQL statt in Dateien, sobald der Historienspeicher Pflicht ist
- Drill-through zu externen Zielen (z. B. Deep-Links ins Ticketsystem)
- Der ältere Datenquellen-Assistent in den Einstellungen (`source-facts.ts`) ist noch nicht an dieses Modell angeschlossen und sollte darin aufgehen
- Aktualisieren einer CSV-Quelle durch erneutes Hochladen

## Prüfen

- `npm run builder:check`: zählt Ergebnisse der Engine an der Ticket-Tabelle nach, prüft Zuordnung und Speicherformat
- `npm run engine:check`: prüft berechnete Mitglieder, Hierarchie-Navigation (Drill-down/-up/-across), Drill-through, Member-Properties/Aliases, erweiterte Formelfunktionen, Grenzfälle (Zahlen, Daten/TZ, leere Daten, > 40 Spalten) und das Home-Tile-Raster
- `npm run cube:check`, `npm run guard:check`: alte MDX-Abfragen und der Veröffentlichungs-Schutz
- `npm run table:check`: Beschriftung der Felder und Aufbau der Ergebnistabelle in allen Kombinationen aus Zeilen, Spalten, Kennzahlen und Summen
- `npm run olap:check`, `npm run time:check`: Zeit-Hierarchie und Ebenen-Aufwärtssummen
- `npm run olap2:check`: vollständige v2-OLAP-Suite (Zeit-/Hierarchiemodell, `CubeIndex`, `upgradeQuery`, Limits/Sandbox, 8-Stufen-Pipeline, erweiterte Formelsprache, N-stufige Tabelle/CSV, v2-Drill-through, v2-Hierarchie-Navigation und Schnittstellen)
- `npm run golden:v1`: 1.590 Golden-Master-Snapshot-Vergleiche für byte-identische v1-Parität
