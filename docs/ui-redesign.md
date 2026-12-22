# UI-Überarbeitung nach netcup-CD (Analyze-Seiten)

Stand 2026-12-22. Gilt zusätzlich zu den Design-Regeln in
`CLAUDE.md`; bei Widerspruch gewinnt `CLAUDE.md`.

## Gemeinsame Bedienung

- Die Navigation markiert die aktuelle URL. Ein verzögerter Fortschrittsbalken zeigt
  den Seitenwechsel an. Auf dem Telefon bleiben alle vier Ziele in der zweiten Zeile
  sichtbar; die Suche öffnet sich in der ersten Zeile neben dem Kontomenü.
- Die globale Suche findet Reports und Dashboards. Der Filter auf der Reports-Seite
  durchsucht auch Ordner. „Cube-Werkzeuge“ bündelt die Aktionen und den Filter für
  jeweils einen Cube. Beide Filter lassen sich unabhängig zurücksetzen.
- Quellen, Reports, Dashboards und Einstellungen verwenden denselben Seitenkopf. Ihre
  Navigation und Bedienelemente folgen der gewählten Sprache (Deutsch oder Englisch).
- Status-Badges unterscheiden Erfolg, Warnung und Fehler durch Beschriftung, Form und
  Textfarbe. Die Vorschau unter Einstellungen → Theme zeigt die Entwürfe für beide
  Modi und den Linkkontrast auf der Kartenfläche. Erst Speichern ändert die Instanz.

## Ausgangslage (Befund)

- Buttons: `.btn` ist standardmäßig gefüllt (Türkis). Dadurch sind auf einer Seite fünf
  und mehr Buttons „primär“ (Source Data: Hinzufügen, Aktualisieren, Umbenennen …).
  `.btn.ghost` ist nur in `reports.css` definiert, fehlt also z. B. in den Einstellungen.
  `.btn.danger` ist eine gefüllte Lachsfläche mit hart codierter Textfarbe.
- Links ohne Klasse fallen auf Browser-Standard zurück (lila „besucht“, z. B. „Mapping öffnen“).
- Tabellenköpfe in VERSALIEN mit Sperrung, Flags wie „ENTWURF“ – entspricht nicht netcup.
- `.chip`, `.nav-group` sind in `globals.css` mehrfach widersprüchlich definiert.
- Reports: Karte in Karte (Cube-Panel mit Tabellen-Panel darin), Buttons gefüllt.
- Dashboards: Liste zeigt nur Titel, keine Vorstellung vom Inhalt.
- Logo: generische Trendlinie, nicht netcup.

## Markenbasis (geprüft auf netcup.com, 2026-11-30)

| Rolle | Dark | Light |
|---|---|---|
| Seite `--bg` | `#0A142D` Nachtblau | `#F3F6F9` |
| Fläche `--panel` | `#141E41` | `#FFFFFF` |
| Marke/Logo `--nc` | `#056473` Petrol | `#056473` |
| Aktion `--link` | `#00C8BE` Türkis | `#00807A` |
| Überschrift `--title` | `#32AAA0` Seegrün | `#056473` |
| Highlight `--lime` | `#BEFF82` (sparsam) | `#7FAE00` |

- Schrift: nur **Titillium Web** (netcup-Hausschrift), selbst gehostet über `next/font`.
  Gewichte 400/600/700. Zahlen tabellarisch.
- Seitentitel (h1) und Abschnittstitel (h2) in `--title` (netcup färbt Überschriften seegrün).
  Fließtext `--ink`, Sekundärtext `--ink-2`/`--ink-3`.
- Buttons wie netcup: Radius 8px (`--r-ctl`), nicht Pille. Karten 14px. Chips/Badges 999px.
- Keine VERSALIEN-Labels. Tabellenköpfe in normaler Schreibung, `--ink-3`, 12.5px, 600.

## Button-System (global, `globals.css`)

| Klasse | Aussehen | Wofür |
|---|---|---|
| `.btn` | neutral, 1px `--border-strong`, transparent | jede normale Aktion |
| `.btn.primary` | gefüllt `--link`, Text `--on-link` | **eine** Hauptaktion pro Ansicht (Anlegen, Speichern) |
| `.btn.danger` | neutral, Text/Border `--bad` | Löschen-Auslöser |
| `.btn.primary.danger` | gefüllt `--bad` | Bestätigung im Dialog („Ja, löschen“) |
| `.btn.quiet` | ohne Rahmen | Tertiär, z. B. „Abbrechen“ in Dialogen |
| `.btn.small` | kompakter | Tabellenzeilen, Toolbars |

## Seitenkopf (`src/components/PageHead.tsx`)

Ein Kopf für alle Analyze-Seiten: optionaler Zurück-Link, Titel (h1, `--title`), ein Satz,
was man hier tut, rechts die Hauptaktion. Ersetzt die leeren `<header className="top reports-head">`.

## Seiten

1. **Source Data** – Tabs als Unterstrich-Tabs (Seitenebene, nicht Segment). Quellen-Tabelle:
   Name + Key untereinander, Cube als Link, Status-Switch, Zeilenaktionen als `.btn small`,
   Löschen als `.btn small danger`. Beispieldaten als eigener Abschnitt mit h2.
2. **Reports** – Cube = Abschnitt mit h2 (Cube-Icon, Name, Anzahl) und Aktionen rechts,
   darunter direkt die Tabelle (keine Karte in Karte). „New report“ = `primary`, Rest neutral.
   Flags „Entwurf“/„Private“ als Pillen in normaler Schreibung.
3. **Dashboards** – Karten mit **Layout-Vorschau**: die Kacheln des Dashboards als Miniatur
   im 12-Spalten-Raster (aus `placeTiles`, nur Rechtecke, keine Daten). Das ist das eine
   auffällige Element der Analyze-Seiten. Detailseite: Zurück-Link statt gefülltem Button.

## Logo

Ein Würfel (seit 2026-11-30), derselbe wie bei den Cube-Abschnitten auf /reports. Im Menü
inline in der Titelfarbe des Themes (`BrandMark.tsx`), `public/logo.svg` ist
derselbe Würfel als Datei (Favicon, Über-Seite). Logo und Name verlinken auf „Home“.

## Nicht Teil dieser Runde

Report-Builder (`.rb-*`, `.eb-*`), Einstellungen-Layout, Cockpit-Startseite – profitieren nur
indirekt von den globalen Tokens/Buttons.
