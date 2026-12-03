# Datenmodell und Report-Baukasten

Stand: 23.11.2026. Beschreibt, wie Auswertungen im Cockpit entstehen. Im Moment gibt es nur Beispieldaten und hochgeladene CSV-Dateien.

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
| **Kennzahl** | Zahl mit Zusammenfassung (Summe, Durchschnitt, Minimum, Maximum), Einheit und – bei Zeitreihen – dem Datum, nach dem sie gebucht wird |
| **Datum** | erzeugt die Zeit-Dimensionen Kalenderwoche, Monat, Wochentag. Mit „Ereignisse zählen“ entsteht eine Kennzahl, z. B. „Eingang“ aus dem Eingangsdatum |
| **Team** | wird zur Dimension „Team“, nach der aufgeteilt und gefiltert wird |
| **Ignorieren** | Spalte wird nicht verwendet |

Dazu kommen pro Cube:

- **Welche Zeilen zählen:** alle, oder nur Zeilen, in denen eine Spalte leer, gefüllt oder gleich einem Wert ist (Ticketbestand = Zeilen ohne Abschlussdatum).
- **Zeilen zählen als Kennzahl:** für Cubes ohne Datum (z. B. „Aktive Tickets“).
- **Berechnete Kennzahlen:** Formel aus anderen Kennzahlen mit `+ - * /`, z. B. `wiedereroeffnet / geschlossen * 100`. Sie werden nach dem Zusammenfassen berechnet, nie als Durchschnitt von Quoten.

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

## 4. Abfrage und Engine (`query.ts`, `engine.ts`)

Eine Abfrage ist ein kleines, geprüftes Objekt, kein Text:

```json
{ "measures": ["offene"], "rows": ["Queue"], "columns": ["Alter"],
  "filters": [{ "dim": "Prioritaet", "members": ["Kritisch", "Hoch"] }],
  "sort": { "by": "offene", "dir": "desc" }, "limit": 10 }
```

- bis zu 8 Kennzahlen, 2 Zeilen-Dimensionen, 1 Spalten-Dimension (Kreuztabelle), 8 Filter
- die Abfrage läuft immer auf dem Server mit den Rechten der Person, die den Report ansieht (`resolve.ts`); in den Browser geht nur das Ergebnis
- alte Reports mit MDX-Text (`SELECT … FROM [cube]`) laufen weiter: der Text wird in dieselbe Abfrage übersetzt

### Ergebnis als Tabelle (`table.ts`)

Das Ergebnis der Engine nennt die Felder auf seinen Achsen selbst (`rowFields`, `columnField`), mit Schlüssel, Name und Dimension. Wie ein Feld heißt, legt genau eine Regel fest, ohne Ausnahme: Es heißt wie das, was auf der Achse liegt.

- eine Dimension ohne Stufen heißt wie sie selbst („Queue“)
- eine Stufe heißt wie die Stufe („Firstname“, „Monat“), auch als einzige Stufe ihrer Dimension („Depositpaid“, nicht „Deposit Paid“)

Der Name der Dimension ist der Zusammenhang, nicht der Name des Felds: Er steht im Baukasten auf der Kachel und in der Tabelle als Tooltip der Kopfzelle („Deposit Paid · Depositpaid“). Tabellenkopf, Seitenfilter, Elementmenü und CSV zeigen denselben Namen.

Zum Vergleich: eazyBI lässt die Kopfzelle über den Zeilenelementen standardmäßig leer und zeigt dort auf Wunsch den Namen der Dimension oder einen eigenen Text. Dort stehen in einer Spalte Elemente mehrerer Ebenen. Hier ist jede Stufe eine eigene Spalte, deshalb trägt sie den Namen der Stufe.

Den Aufbau der Tabelle berechnet `cubeTable`: Kopfzeilen mit ihren Spannen, Zeilenköpfe, Summenzeile und Summenspalte. Eine Kreuztabelle hat drei Kopfzeilen: die Beschriftung der Spaltendimension, darunter ihre Elemente, darunter die Kennzahlen. Die Tabelle im Editor, im fertigen Report und im Dashboard sowie der CSV-Export zeichnen alle dieses eine Layout.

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
- Der ältere Datenquellen-Assistent in den Einstellungen (`source-facts.ts`) ist noch nicht an dieses Modell angeschlossen und sollte darin aufgehen
- Hierarchien (z. B. Jahr → Monat → Tag als eine Dimension) und Eigenschaften von Dimensionswerten
- Aktualisieren einer CSV-Quelle durch erneutes Hochladen

## Prüfen

- `npm run builder:check`: zählt Ergebnisse der Engine an der Ticket-Tabelle nach, prüft Zuordnung und Speicherformat
- `npm run cube:check`, `npm run guard:check`: alte MDX-Abfragen und der Veröffentlichungs-Schutz
- `npm run table:check`: Beschriftung der Felder und Aufbau der Ergebnistabelle in allen Kombinationen aus Zeilen, Spalten, Kennzahlen und Summen
