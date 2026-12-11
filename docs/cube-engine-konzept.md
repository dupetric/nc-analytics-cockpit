# Zielkonzept: Cube-Engine und eazyBI-Dimensionskärtchen (Runde 15a)

Stand: 11.12.2026 (Runde 15b abgeschlossen: Schritte 15b.1–15b.7 inkl. N-stufiger Tabelle, v2-Drill-through, v2-Hierarchie-Navigation und Schnittstellen umgesetzt; Runde 15c Editor-UI folgt) · Grundlage: `.agents/skills/eazybi-report-builder/SKILL.md`, `.agents/skills/verify-without-shell/SKILL.md`, `CLAUDE.md`, vollständiger Code-Stand nach Runde 14 (`ce57ba4`) sowie Screenshots `design-plans/evidence/r14-editor-*.png`.

---

## 1. Architekturentscheidung: Erweitern oder neu bauen?

### Entscheidung

**Modularer Neubau des OLAP-Kerns (Abfragemodell v2, spaltenbasierter Fakten-/Hierarchie-Index, 6-stufige Engine-Pipeline, N-stufiges Tabellenlayout) bei gezieltem Erhalt der bewährten Infrastruktur.**

Es bleibt bei **einer** Engine und **einer** Kette:
`Quelle → Mapping (definition.ts) → Cube (schema.ts) → Abfrage (query.ts + upgradeQuery) → Engine → CubeView`.
Keine parallelen Alt-/Neu-Ausführungspfade: Bestandsabfragen (v1-JSON und Legacy-MDX) laufen am einzigen Einstiegspunkt durch eine reine Funktion `upgradeQuery` in dieselbe Engine.

### Begründung & kritische Bewertung von Runde 14 (`ce57ba4`)

| Bereich | Was aus Runde 14 solide ist (behalten) | Wo der heutige Stand (inkl. Runde 14) an eazyBI scheitert (neu bauen) |
|---|---|---|
| **Parsing & Datenzugriff** | `toNumber`, `toDay`, `readDay`, `readText`, `readNumber`, `extractCubeData` in `src/lib/cube/definition.ts`; LRU-Cache in `live-facts.ts`; serverseitige Rechtegrenze `cubeScope` in `resolve.ts`. | `CubeFact[]` (`schema.ts:107`) dupliziert pro Kennzahl ein volles `dims`-Objekt (bei 50.000 Zeilen × 5 Kennzahlen = 250.000 Objekte). Fehlende Dimensionswerte werden in `engine.ts:364,371` still verworfen statt unter `(none)` summiert. |
| **Hierarchien & Zeit** | `timeHierarchies` liefert Zeitbäume; `Wochentag` wurde in `hierarchy.ts:31` aus der Drill-Kette ausgeschlossen. | Jede Ebene ist als eigene flache `CubeDimension` modelliert (`definition.ts:293`). Es gibt kein `All`-Mitglied, kein `Quarter`, keine getrennten Zeit-Hierarchien (`Default` vs. `Weekly`) – Wochen hängen unter Monaten (`weeksByMonth` in `definition.ts:726`), was Monatsgrenz-Abweichungen erzeugt (`olap-check.ts:137`). `drillDown` in `hierarchy.ts:106` ersetzt die Achsen-Ebene und legt einen Seitenfilter an, statt in-place `+`/`-` aufzuklappen oder selektierte Mitglieder in eine Ebene zu drillen. |
| **Abfragemodell** | Validiertes JSON via `zod`, zentrale `CUBE_LIMITS` in `query.ts:20`, `prepareCubeQuery` validiert einmalig. | Harte Grenzen: `rows.max(2)`, `columns.max(1)` (`query.ts:71-73`); `Measures` ist keine Dimension und fest in Spalten verankert (`MeasuresTile` in `DimensionTile.tsx:215`). Mitgliederauswahl ist mit `filters` verschmolzen (`model.ts:9`), sodass eine Dimension auf einer Achse und im Seitenfilter nicht unabhängig selektiert werden kann. Kein Zustand für Ebenen-Wahl, Expand/Collapse, Lesezeichen, relative Zeit-Mitglieder, Zeitfilter oder Zellformatierung. |
| **Engine & Formelsprache** | Monoid-Merge (`mergeAggInto` in `engine.ts:125`), Per-Cell-Memoization (`valueIn` in `engine.ts:423`), sichere Funktionen (`abs`..`clamp` in `expr.ts:18`), berechnete Mitglieder (`member-expr.ts`) und `drillthrough.ts` mit `cubeScope`. | `executeQuery` (`engine.ts:240-938`) ist ein 700-Zeilen-Monolith voller Spezialfälle für `rowDims.length === 1` vs. `2` (`engine.ts:443,479,683,736`). Kein echter Zellkontext mit Tupel-Override (`tuple(...)`), kein Zeitversatz (`prevPeriod`, `shift`), keine Bedingungen (`if`, Vergleiche), kein `cumulative()` in Formeln. `showEmpty` wirkt nur bei genau 1 Zeilendimension (`engine.ts:312`). Formel-Mitglieder im Seitenfilter liefern 0 Zeilen (`engine.ts:285`). Keine `Hide empty`-Stufe nach Kennzahlberechnung. |
| **Kärtchen & Editor** | `useHistory`, `Dialog`, `Popover`, `DrillThroughDialog`, `csv.ts`, `ReportEditorShell`. | Abweichung von eazyBI (sichtbar in `r14-editor-available-open-0.png`, `r14-editor-zone-open-0.png`): `Zeit` steht trotz Platzierung in Rows weiterhin oben in `Dimensions` (`ReportBuilder.tsx:439`); Kärtchen öffnen ein schwebendes Popover (`.eb-dimpop`) statt an Ort und Stelle aufzuklappen; `TimeLevelRow` (`DimensionTree.tsx:179`) und `AvailableTile` (`ReportBuilder.tsx:817`) erzwingen `→ Rows`; Spaltenmitglieder in `CubeView.tsx:634` haben kein Menü; kein Zellmenü; `Page filters` hat keinen `Nonempty`-Schalter. |

Ein weiteres Aufbohren der monolithischen `executeQuery` um N-Dimensionen je Achse, `Measures` auf beliebigen Achsen, In-place-Hierarchiebäume, Tupel-Formeln und `Hide empty` würde die Spezialfälle quadratisch vermehren. Der modulare Neubau des Kerns ist kleiner, schneller, strenger typisiert und pro Stufe isoliert prüfbar.

### Gegenüberstellung: eazyBI → Heute → Ziel

| eazyBI-Fähigkeit | Heute (Status · Datei & Funktion) | Lücke | Ziel (15b / 15c) |
|---|---|---|---|
| **Hierarchien & Ebenen, `All`-Member, `(none)`** | **Teilweise** · `schema.ts:48` (`levels`), `definition.ts:292,341,667` (`cubeFromDefinition`, `timeHierarchies`) | Ebenen sind flache Einzel-Dimensionen; kein `All`-Mitglied; fehlende Werte in `engine.ts:364,371` verworfen; kein `(none)`. | **15b**: Erstklassige `CubeHierarchy` mit `All`-Member (`__ALL__`), `(none)`-Zweig (`__NONE__`) und echter Eltern-Kind-Struktur im `CubeIndex`. |
| **Mehrere Hierarchien je Dimension** | **Fehlt** · `definition.ts:53,667` (`TIME_PARTS`, `timeHierarchies`) | Nur eine vermischte Zeit-Kette `Jahr → Monat → KW → Tag → Wochentag`; kein `Quarter`; Wochen kreuzen Monate. | **15b**: `Time` mit `default` (`Year/Quarter/Month/Day`), `weekly` (`ISO Year/ISO Week/Day`) und flacher `weekday`-Ebene; generisch für künftige Multi-Hierarchien. |
| **Member-Properties & Distinct Count** | **Teilweise** · `definition.ts:96,344,564` (`propertyOf`, `extractCubeData`), `schema.ts:15` (`CubeAggregate`) | Properties vorhanden, aber nicht im Editor sichtbar; `distinctCount` fehlt in `CubeAggregate`. | **15b**: `distinctCount` als Aggregationsart in `schema.ts`/`definition.ts`/`fact-index.ts`; Properties in Members-API und Kärtchen-Suche/Tooltips. |
| **Mehrere Dimensionen auf Rows & Columns (Cross-Join)** | **Teilweise** · `query.ts:22-23` (`rows` max 2, `columns` max 1), `engine.ts:443-451,683-715` | Maximal 2 Zeilen-, 1 Spaltendimension; fest verdrahtete 1/2-Dim-Zweige. | **15b**: Generischer Cross-Join bis `4` Dimensionen je Achse (`rows` & `columns`), gebremst durch `maxAxisTuples` & `maxCells`. |
| **`Measures` als vollwertige Dimension** | **Fehlt** · `query.ts:69`, `DimensionTile.tsx:215` (`MeasuresTile`), `table.ts:141` | `Measures` fest in Spalten, nicht verschiebbar. | **15b/15c**: `Measures` ist Achsen-Eintrag (`"Measures"`), standardmäßig in Columns, verschiebbar nach Rows oder Page filters, nie entfernbar (min. 1 Kennzahl). |
| **Mitgliederauswahl getrennt von Seitenfiltern** | **Fehlt** · `model.ts:9,150,298` (`selection`, `setMembers`), `query.ts:75,99` | Eine einzige `filters`-Liste für Achse + Page; kein Ebenen-Modus, keine Bookmarks, kein Expand-Zustand. | **15b/15c**: `DimensionSpec` trennt Achsen-Auswahl (`all` / `level` / `members` / `drilledLevel` / `expanded` / `bookmarks`) von `page`-Auswahl bei geteilter Hierarchie. |
| **Auswertungsreihenfolge (eazyBI)** | **Teilweise** · `engine.ts:14-19,729-850` | `cumulative`/`prev` laufen vor `rowFilters`/`top`; keine `Hide empty`-Stufe nach Formelauswertung. | **15b**: Exakte 8-Stufen-Pipeline (Pages → Achsen/Nonempty → Zellkontext & Row-Filter → Hide Empty → Top N/Order → Add Calculated auf sichtbaren Zeilen → Totals). |
| **Summen (Formel neu auswerten, kein Doppelzählen)** | **Vorhanden** (Basis) / **Teilweise** (Hierarchien) · `engine.ts:806-840` (`mergeAggInto`) | Re-evaluiert Formeln korrekt über Monoid-Merge, kennt aber keine überlappenden Parent+Kind-Zeilen. | **15b**: Deduplizierte Blattmenge sichtbarer regulärer Zeilen/Spalten → Monoid-/Masken-Aggregation → volle Formel-Neuauswertung. |
| **Berechnete Kennzahlen (Tupel, Zeit, Bedingungen, Kumulation)** | **Teilweise** · `expr.ts:18-40,299-336` (`parseCalcExpr`, `evalCalcExpr`) | Nur `+ - * /`, Klammern, 7 Mathe-Funktionen auf aktueller Zelle; keine Tupel, kein `if`, kein `prevPeriod`/`cumulative`. | **15b**: Erweiterte sichere AST-Sprache: `tuple(...)`, `prevPeriod(...)`, `shift(...)`, `parent(...)`, `if(...)`, Vergleiche, `and`/`or`/`not`, `isEmpty(...)`, `cumulative(...)`, `movingAvg(...)` – weiter ohne `eval`. |
| **Berechnete Mitglieder** | **Vorhanden** (Basis) · `member-expr.ts`, `engine.ts:268-305,516-562` | Formel-Mitglieder im Seitenfilter greifen nicht (`engine.ts:285`); keine Hierarchie-Zuordnung. | **15b/15c**: Vollständig im Zellkontext (auch in Seitenfiltern), pro Hierarchie, mit `edit`-Link direkt als Chip in Sektion 1 des Kärtchens. |
| **Zeit: relative Zeiträume & `Filter time`** | **Fehlt** · nicht vorhanden | Keine relativen Chips (`Last 30 days`, `Current month`, …), kein Datumsbereichs-Filter. | **15b/15c**: 9 eingebaute relative Zeit-Presets (Default + Weekly) als Chips im Time-Kärtchen; `timeFilter` (exakt & relativ „between“) im Member-Menü + Toolbar-Chip. |
| **Drill: Expand/Collapse (`+`/`-`), Drill into, across, through** | **Teilweise** · `hierarchy.ts`, `drillthrough.ts`, `CubeView.tsx:604` | Kein In-place `+`/`-` in der Tabelle; kein `Drill into` auf selektierten Mitgliedern; kein Spaltenmitglied-Menü; Zellklick springt direkt in Drill-through ohne Zellmenü. | **15b/15c**: Inline `+`/`-` in Zeilen-/Spaltenköpfen; Kärtchen-Sektion 3 (`Drill into or expand`); Member-Menü auf Zeilen **und** Spalten; Zellmenü (Drill through / into / across). |
| **Sortierung, Top/Bottom N (+ „All others“), Zeilenfilter** | **Teilweise** · `query.ts:84,106,120`, `engine.ts:775-804,880-915` | Kein „All others“ nach Top N; keine Textfilter (`matches` / `not matches`); keine Sortierung/Filter auf mehrdimensionalen Spaltenkoordinaten. | **15b/15c**: `others: true` (Monoid-Aggregat der Restzeilen); `matches`/`notMatches` (ReDoS-geschützt); `colCoord: string[]` für N-Dim-Spalten. |
| **Nonempty (Rows & Pages) vs. Hide empty** | **Teilweise** · `query.ts:101` (`showEmpty`), `engine.ts:312` | `showEmpty` nur für 1 Zeilendimension; kein `Nonempty` auf Page filters (links→rechts kaskadierend); kein `Hide empty` nach Kennzahlberechnung. | **15b/15c**: `nonEmpty.rows` (beliebige N Dims), `nonEmpty.pages` (kaskadierend links→rechts), Toolbar-Schalter `Hide empty` (Rows/Columns nach Zellauswertung). |
| **Add calculated** | **Teilweise** · `query.ts:43` (`pctOfTotal`, `cumulative`, `prev`, `prevChange`, `prevChangePct`) | Es fehlen: Statistical (`avg`, `median`, `min`, `max`), `linearTrend`, `emptyAsZero`, `monthAgo`, `yearAgo`. | **15b/15c**: Vollständiges eazyBI-Set über sichtbare Zeilen (`timeAgo` über Zeit-Index). |
| **Formatierung (Kennzahlen & bedingte Zellformatierung)** | **Teilweise** · `FormulaDialog.tsx:27` (5 Presets), keine Zellformatierung | Keine Dauer-/Datumsformate; keine bedingten Zellregeln (Range, Exact, Top/Bottom, Heatmap). | **15b/15c**: Erweiterte `MeasureFormat`-Presets (inkl. Dauer h:m / Tage / Datum) + deklarative `cellFormats` mit Theme-Tokens (first match wins). |
| **Dimensionskärtchen & Editor-Bedienung** | **Abweichend** · `DimensionTile.tsx`, `DimensionTree.tsx`, `ReportBuilder.tsx` | Schwebendes Popover statt In-place-Kärtchen; `→ Rows`-Buttons; Klick legt in Rows ab; `Zeit` doppelt in `Dimensions` und `Rows`. | **15c**: Exakte eazyBI-Kärtchen-Anatomie (in-place aufklappend, Sektionen 1–4 + Fuß `Page filters`), **kein `→ Rows`**, gleichberechtigte 3-Zonen-Platzierung (Drag + WCAG-2.5.7-Menü). |

---

## 2. Zielmodell der Abfrage (`CubeQuery` v2 & Upgrade-Weg)

### Designprinzipien

1. **Diskriminierte Versionierung ohne Bruch bestehender Tests**:
   - `cubeQuerySchema = z.union([cubeQueryV1Schema, cubeQueryV2Schema])`.
   - `cubeQueryV1Schema` bleibt **unverändert** (inkl. `rows.max(2)`, `columns.max(1)`, bisheriger `CALC_FNS` und byte-identischem `querySpec` – sichert `scripts/builder-check.ts:370,457-470,515-533`).
   - `cubeQueryV2Schema` trägt `v: z.literal(2)` als Pflicht-Diskriminante.
   - `parseQuerySpec` / `parseCubeQuery` nehmen v1 und v2 an; am **einzigen Einstiegspunkt** (`prepareCubeQuery` in `query.ts`, gerufen von `executeQuery`, `drillThroughRows`, `guard.ts`) überführt `upgradeQuery(cube, q)` jede v1-Query verlustfrei in `CubeQueryV2`.
2. **Speicherstabilität**: Unveränderte Bestands-Reports bleiben v1-JSON bis sie im Editor gespeichert werden (bzw. unveränderte v1-Queries serialisieren über `querySpec` byte-identisch). Neue Reports aus dem Editor speichern direkt `v: 2`.

### TypeScript- / Zod-Skizze (`CubeQueryV2`)

```ts
export const MEASURES_DIM = "Measures";
export const ALL_MEMBER_KEY = "__ALL__";
export const NONE_MEMBER_KEY = "__NONE__";

export const RELATIVE_TIME_IDS = [
  "current_month", "prev_month", "last_12_months", "last_30_days",
  "current_year", "prev_year",
  "current_week", "prev_week", "last_4_weeks",
] as const;
export type RelativeTimeId = (typeof RELATIVE_TIME_IDS)[number];

export const CALC_FNS_V2 = [
  "pctOfTotal", "cumulative",
  "prev", "prevChange", "prevChangePct",
  "monthAgo", "monthAgoChange", "monthAgoChangePct",
  "yearAgo", "yearAgoChange", "yearAgoChangePct",
  "statAvg", "statMedian", "statMin", "statMax",
  "linearTrend", "emptyAsZero",
] as const;
export type CalcFnV2 = (typeof CALC_FNS_V2)[number];

export const ROW_FILTER_OPS_V2 = [
  "eq", "ne", "gt", "gte", "lt", "lte", "between", "matches", "notMatches",
] as const;

export const FORMAT_TONES = ["good", "warn", "bad", "accent", "muted", "bold"] as const;

/** Referenz auf ein einzelnes Element in einer Dimension (additiv kombinierbar). */
export const memberRefSchema = z.discriminatedUnion("t", [
  z.object({ t: z.literal("all") }),
  z.object({ t: z.literal("m"), k: z.string().min(1).max(200), l: z.string().max(80).optional() }),
  z.object({ t: z.literal("cm"), k: z.string().regex(CALCULATED_MEMBER_KEY) }),
  z.object({ t: z.literal("rel"), id: z.enum(RELATIVE_TIME_IDS) }),
]);
export type MemberRef = z.infer<typeof memberRefSchema>;

/** Strukturierte Datumsgrenze für "Filter time" (exakt oder relativ zu today). */
export const timeBoundSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("exact"), day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }),
  z.object({
    kind: z.literal("relative"),
    offset: z.number().int().min(-3650).max(3650),
    unit: z.enum(["day", "week", "month", "quarter", "year"]),
  }),
]);
export type TimeBound = z.infer<typeof timeBoundSchema>;

/** Zustand EINER Dimension (Achsen-Auswahl + optional unabhängige Seitenfilter-Auswahl). */
export const dimensionSpecSchema = z.object({
  /** Gewählte Hierarchie (Standard-Hierarchie wird weggelassen, z. B. "weekly" für Time). */
  hierarchy: z.string().trim().min(1).max(40).optional(),
  /** Wie die Achsen-Mitglieder bestimmt werden: All-Member, ganze Ebene, oder Einzel-Chips. */
  mode: z.enum(["all", "level", "members"]).default("all"),
  /** Aktive Ebene bei mode === "level" (Kärtchen-Sektion "All hierarchy level members"). */
  level: z.string().trim().min(1).max(80).optional(),
  /** Gewählte Einzel-Chips bei mode === "members" (additiv: All, Regulär, Bookmarks, Relativ, cm_*). */
  members: z.array(memberRefSchema).max(CUBE_LIMITS.filterMembers).optional(),
  /** "Drill into or expand": alle selektierten Mitglieder bis zu dieser Ebene aufschlüsseln. */
  drilledLevel: z.string().trim().min(1).max(80).optional(),
  /** Im Ergebnis per "+" aufgeklappte Mitgliedspfade (z. B. ["__ALL__", "Jahr:2026"]). */
  expanded: z.array(z.string().min(1).max(240)).max(CUBE_LIMITS.v2.maxExpanded).optional(),
  /** Aufgeklappte Eltern, deren eigene Zeile abgewählt wurde (Kinder bleiben sichtbar). */
  hiddenParents: z.array(z.string().min(1).max(240)).max(CUBE_LIMITS.v2.maxExpanded).optional(),
  /** "Expand all" aktiv (alle Ebenen bis zur tiefsten bzw. drilledLevel aufklappen). */
  expandAll: z.literal(true).optional(),
  /** Lesezeichen-Chips im Kärtchen (bleiben auch abgewählt sichtbar). */
  bookmarks: z.array(memberRefSchema).max(CUBE_LIMITS.v2.maxBookmarks).optional(),
  /** Unabhängige Auswahl im Seitenfilter-Dropdown (leer/abwesend = All). */
  page: z.object({
    members: z.array(memberRefSchema).max(CUBE_LIMITS.filterMembers),
  }).optional(),
  /** Nur für Zeitdimension: "Filter time" (Datum zwischen from und to, inklusiv). */
  timeFilter: z.object({
    from: timeBoundSchema.optional(),
    to: timeBoundSchema.optional(),
  }).optional(),
});
export type DimensionSpec = z.infer<typeof dimensionSpecSchema>;

/** Ein Platz auf Rows oder Columns: Dimension (oder "Measures"), optional fixe Level-Spalte (v1-Bridge). */
export const axisEntrySchema = z.object({
  dim: z.string().trim().min(1).max(80),
  /** Nur für v1-Upgrade mehrstufiger Ebenen als getrennte Spalten (z. B. Firstname | Lastname). */
  fixedLevel: z.string().trim().min(1).max(80).optional(),
});

/** Formatierung einer berechneten Kennzahl. */
export const measureFormatSchema = z.object({
  kind: z.enum(["default", "integer", "decimal", "intPercent", "decPercent", "durationHours", "durationDays", "durationHm", "date"]),
  decimals: z.number().int().min(0).max(4).optional(),
  unit: z.string().max(12).optional(),
});

/** Bedingte Zellformatierung (first match wins, ausschließlich Theme-Tokens). */
export const cellFormatRuleSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("range"), min: z.number().finite().optional(), max: z.number().finite().optional(), tone: z.enum(FORMAT_TONES) }),
  z.object({ kind: z.literal("exact"), value: z.number().finite(), tone: z.enum(FORMAT_TONES) }),
  z.object({ kind: z.literal("topBottom"), dir: z.enum(["top", "bottom"]), n: z.number().int().min(1).max(100), tone: z.enum(FORMAT_TONES) }),
  z.object({ kind: z.literal("heatmap"), lowTone: z.enum(FORMAT_TONES), highTone: z.enum(FORMAT_TONES) }),
]);

export const cubeQueryV2Schema = z.object({
  v: z.literal(2),
  /** Gewählte Kennzahlen in Darstellungsreihenfolge (min. 1). */
  measures: z.array(key).min(1, "Mindestens eine Kennzahl wählen.").max(CUBE_LIMITS.v2.measures),
  /** Zeilenachse (0–4 Einträge; kann "Measures" enthalten). */
  rows: z.array(axisEntrySchema).max(CUBE_LIMITS.v2.axisDims).default([]),
  /** Spaltenachse (0–4 Einträge; Standard: [{ dim: "Measures" }]). */
  columns: z.array(axisEntrySchema).max(CUBE_LIMITS.v2.axisDims).default([{ dim: MEASURES_DIM }]),
  /** Seitenfilter-Dimensionen in Reihenfolge von links nach rechts (kann "Measures" enthalten). */
  pages: z.array(key).max(CUBE_LIMITS.pages).optional(),
  /** Zustand je genutzter Dimension (Schlüssel = logische Dimensions-ID). */
  dimensions: z.record(key, dimensionSpecSchema).default({}),
  /** Nonempty-Schalter auf Zonenebene (Rows default true, Pages default false). */
  nonEmpty: z.object({ rows: z.boolean().optional(), pages: z.boolean().optional() }).optional(),
  /** Hide empty nach Zellberechnung (Toolbar). */
  hideEmpty: z.object({ rows: z.boolean().optional(), columns: z.boolean().optional() }).optional(),
  /** Summenzeile / Summenspalte (Standard: rows=true, columns=false). */
  totals: z.object({ rows: z.boolean().optional(), columns: z.boolean().optional() }).optional(),
  /** Zeilenfilter auf Kennzahlen, Calc-Spalten oder Zeilen-Label (Text: matches/notMatches). */
  rowFilters: z.array(z.object({
    target: z.enum(["measure", "label"]).default("measure"),
    measure: key.optional(),
    colCoord: z.array(member).max(CUBE_LIMITS.v2.axisDims).optional(),
    op: z.enum(ROW_FILTER_OPS_V2),
    value: z.number().finite().optional(),
    value2: z.number().finite().optional(),
    pattern: z.string().min(1).max(CUBE_LIMITS.v2.maxRegexLen).optional(),
  })).max(CUBE_LIMITS.rowFilters).optional(),
  /** Top / Bottom N auf sichtbaren Zeilen, optional mit aggregierter Zeile "All others". */
  top: z.object({
    measure: key,
    colCoord: z.array(member).max(CUBE_LIMITS.v2.axisDims).optional(),
    n: z.number().int().min(1).max(CUBE_LIMITS.limit),
    dir: z.enum(["top", "bottom"]),
    others: z.boolean().optional(),
  }).optional(),
  /** Sortierung (Kennzahl, Calc-Key, "label" oder Summenspalte). */
  sort: z.object({
    by: key,
    dir: z.enum(["asc", "desc"]),
    colCoord: z.array(member).max(CUBE_LIMITS.v2.axisDims).optional(),
    total: z.literal(true).optional(),
  }).optional(),
  limit: z.number().int().min(1).max(CUBE_LIMITS.limit).optional(),
  /** "Add calculated": abgeleitete Spalten über sichtbare Zeilen (v1-Upgrade setzt scope: "dimension" bei cumulative). */
  calcs: z.array(z.object({
    of: key,
    fn: z.enum(CALC_FNS_V2),
    scope: z.enum(["visible", "dimension"]).optional(),
  })).max(CUBE_LIMITS.v2.calcs).optional(),
  /** Report-spezifische berechnete Kennzahlen (calc_*). */
  calculated: z.array(z.object({
    key: z.string().regex(CALCULATED_KEY),
    label: z.string().trim().min(1).max(60),
    expr: z.string().trim().min(1).max(CUBE_LIMITS.v2.maxExprLen),
    unit: z.string().max(12).optional(),
    decimals: z.number().int().min(0).max(4).optional(),
    format: measureFormatSchema.optional(),
  })).max(CUBE_LIMITS.v2.calculated).optional(),
  /** Report-spezifische berechnete Mitglieder (cm_*). */
  calculatedMembers: z.array(z.object({
    dim: key,
    hierarchy: z.string().trim().min(1).max(40).optional(),
    key: z.string().regex(CALCULATED_MEMBER_KEY),
    label: z.string().trim().min(1).max(60),
    members: z.array(member).min(1).max(100).optional(),
    expr: z.string().trim().min(1).max(CUBE_LIMITS.v2.maxExprLen).optional(),
    unit: z.string().max(12).optional(),
    decimals: z.number().int().min(0).max(4).optional(),
  })).max(CUBE_LIMITS.calculatedMembers).optional(),
  /** Report-lokale Anzeige-Aliase (stabile Schlüssel darunter). */
  memberLabels: z.record(key, z.record(member, z.string().trim().min(1).max(80))).optional(),
  /** Bedingte Zellformatierung je Zielspalte (measure + optionale colCoord). */
  cellFormats: z.array(z.object({
    measure: key,
    colCoord: z.array(member).max(CUBE_LIMITS.v2.axisDims).optional(),
    rules: z.array(cellFormatRuleSchema).min(1).max(CUBE_LIMITS.v2.maxFormatRulesPerCol),
  })).max(CUBE_LIMITS.v2.maxCellFormats).optional(),
  /** Internes Kompatibilitätsflag (nur von upgradeQuery für v1 gesetzt): keine `(none)`-Zeilen, v1-Spaltennamen. */
  compat: z.literal("v1").optional(),
});
export type CubeQueryV2 = z.infer<typeof cubeQueryV2Schema>;
```

### Limits (`CUBE_LIMITS`, zentral in `src/lib/cube/query.ts`)

| Limit | v1 (unverändert) | v2 (neu) | Deutsche Fehlermeldung bei Überschreitung |
|---|---|---|---|
| `measures` | 8 | 12 | `Maximal 12 Kennzahlen gleichzeitig erlaubt.` |
| `axisDims` (`rows` / `columns`) | rows: 2, cols: 1 | je 4 (gesamt max. 8 platzierte Dimensionen) | `Maximal 4 Dimensionen pro Achse erlaubt.` |
| `pages` | 8 | 8 | `Maximal 8 Seitenfilter gleichzeitig erlaubt.` |
| `maxRows` / `maxColumnMembers` | 1.000 / 40 | 1.000 / 80 Spaltentupel | (Kürzung + `hiddenRows` / `hiddenColumns`) |
| `maxCells` | – | 40.000 Zellen | `Das Ergebnis überschreitet 40.000 Zellen – bitte Filter oder Ebenen einschränken.` |
| `maxExpanded` / `maxBookmarks` | – | 200 / 50 je Dimension | `Maximal 200 aufgeklappte Elemente bzw. 50 Lesezeichen pro Dimension erlaubt.` |
| `calcs` / `calculated` / `calculatedMembers` | 8 / 8 / 16 | 12 / 16 / 16 | `Maximal … berechnete Spalten / Kennzahlen / Mitglieder erlaubt.` |
| `maxExprLen` / `maxAstDepth` / `maxTupleLookups` | 300 / – / – | 500 / 16 / 50.000 | `Formel zu lang oder zu tief verschachtelt.` / `Berechnungslimit überschritten.` |
| `maxCellFormats` / `maxFormatRulesPerCol` | – | 20 / 10 | `Maximal 20 Spalten mit je 10 Formatierungsregeln erlaubt.` |
| `maxRegexLen` | – | 80 (ohne verschachtelte Quantifier) | `Suchmuster zu lang oder unzulässig komplex.` |
| `maxSpecLen` | 12.000 | 24.000 | `Die Abfrage ist zu lang.` |

### Upgrade-Pfad für Alt-Abfragen (`upgradeQuery`)

Eine einzige reine Funktion `upgradeQuery(cube: CubeDef, q: CubeQueryV1 | CubeQueryV2): CubeQueryV2` in `src/lib/cube/upgrade.ts`:

- **Regel 1 (`Measures`)**: v1 hat `Measures` implizit ganz innen auf `columns` → `columns = [...v1Cols, { dim: "Measures" }]`.
- **Regel 2 (Ebenen-Schlüssel → logische Dimension)**:
  - `Jahr`, `Monat`, `Tag` → `dim: "Time"`, `hierarchy: "default"`, `mode: "level"`, `level: <key>`.
  - `Zeit` (Legacy-Kalenderwoche `"KW 46"`) → `dim: "Time"`, `hierarchy: "legacy_week"` (bzw. `level: "Zeit"`), sodass der exakte Schlüssel `"KW 46"` unverändert bleibt.
  - `Wochentag` → `dim: "Time"`, `hierarchy: "weekday"`, `mode: "level"`, `level: "Wochentag"`.
  - Gruppierte Dimensionen (z. B. `firstname`, `lastname` in `Person`) → `fixedLevel` bleibt gesetzt, damit `rows: ["firstname", "lastname"]` als zwei Spalten wie in `table-check.ts` gerendert wird.
- **Regel 3 (`filters` & `pages`)**:
  - Ein Filter auf eine Achsen-Dimension setzt `dimensions[dim].mode = "members"` (oder bei Level-Achsen die gefilterten Mitglieder dieser Ebene); steht sie zusätzlich in `pages`, wird derselbe Filter als `page` eingetragen.
  - Ein Filter auf eine Nicht-Achsen-Dimension erzeugt einen Eintrag in `pages` (wie `pageDims` in `model.ts:143`) mit `dimensions[dim].page.members`.
  - Mehrfache `filters`-Einträge für dieselbe Dimension werden vorab geschnitten (wie heute in `engine.ts:350` und `pageFilterLine`).
- **Regel 4 (Flags & `calcs`)**:
  - `showEmpty: true` → `nonEmpty: { rows: false }` (nur bei 1 Zeilendimension aktiv wie in v1 `compat: "v1"`).
  - `totalRow: false` → `totals.rows = false`; `totalColumn: true` → `totals.columns = true`.
  - `calcs` mit laufender Berechnung (`cumulative`, `prev`, `prevChange`, `prevChangePct`) erhalten `scope: "dimension"`, sodass v1-Auswertungen vor Top N / Sort (`builder-check.ts:197`) exakt gleich bleiben; `pctOfTotal` erhält `scope: "visible"`.
  - `sort.member` / `rowFilters[].member` / `top.member` → `colCoord: [member]`.
- **Regel 5 (Legacy-MDX)**: `parseMdx(src)` → `fromMdx(parsed)` → `upgradeQuery(cube, v1)` → `executeQuery`.

#### Beispiele Alt → Neu

**Beispiel 1 – Zeitreihe (`eingang`)**
```json
// Alt (v1)
{ "measures": ["eingang", "geschlossen"], "rows": ["Zeit"] }

// Nach upgradeQuery (v2 intern)
{
  "v": 2, "compat": "v1",
  "measures": ["eingang", "geschlossen"],
  "rows": [{ "dim": "Time", "fixedLevel": "Zeit" }],
  "columns": [{ "dim": "Measures" }],
  "dimensions": { "Time": { "hierarchy": "legacy_week", "mode": "level", "level": "Zeit" } }
}
```

**Beispiel 2 – Kreuztabelle mit Seitenfilter, Zeilenfilter, Top N, Calc und Summenspalte**
```json
// Alt (v1)
{
  "measures": ["eingang"], "rows": ["Queue"], "columns": ["Prioritaet"],
  "pages": ["Team"], "filters": [{ "dim": "Team", "members": ["technical"] }],
  "calcs": [{ "of": "eingang", "fn": "pctOfTotal" }],
  "top": { "measure": "eingang", "member": "Hoch", "n": 2, "dir": "top" },
  "totalColumn": true
}

// Nach upgradeQuery (v2 intern)
{
  "v": 2, "compat": "v1",
  "measures": ["eingang"],
  "rows": [{ "dim": "Queue" }],
  "columns": [{ "dim": "Prioritaet" }, { "dim": "Measures" }],
  "pages": ["Team"],
  "dimensions": {
    "Queue": { "mode": "level", "level": "Queue" },
    "Prioritaet": { "mode": "level", "level": "Prioritaet" },
    "Team": { "mode": "all", "page": { "members": [{ "t": "m", "k": "technical" }] } }
  },
  "calcs": [{ "of": "eingang", "fn": "pctOfTotal", "scope": "visible" }],
  "top": { "measure": "eingang", "colCoord": ["Hoch"], "n": 2, "dir": "top" },
  "totals": { "rows": true, "columns": true }
}
```

**Beispiel 3 – Neue eazyBI-Abfrage (v2 nativ: Measures auf Rows, Time Default aufgeklappt, Zeitfilter, Tupel-Kennzahl)**
```json
{
  "v": 2,
  "measures": ["eingang", "geschlossen", "calc_krit_anteil"],
  "rows": [{ "dim": "Measures" }],
  "columns": [{ "dim": "Time" }],
  "pages": ["Team"],
  "dimensions": {
    "Time": {
      "hierarchy": "default",
      "mode": "all",
      "expanded": ["__ALL__", "Jahr:2026"],
      "timeFilter": {
        "from": { "kind": "relative", "offset": -30, "unit": "day" },
        "to": { "kind": "relative", "offset": 0, "unit": "day" }
      }
    },
    "Team": { "mode": "all" }
  },
  "hideEmpty": { "rows": true },
  "totals": { "rows": false, "columns": true },
  "calculated": [
    {
      "key": "calc_krit_anteil",
      "label": "Anteil Kritisch",
      "expr": "if(eingang > 0, tuple(eingang, Prioritaet=\"Kritisch\") / eingang * 100, 0)",
      "format": { "kind": "decPercent", "decimals": 1, "unit": "%" }
    }
  ]
}
```

---

## 3. Zielarchitektur der Engine & Formelsprache

### Modul-Aufteilung unter `src/lib/cube/` (alle Core-Module bleiben `PURE`)

| Modul | Status | Verantwortung |
|---|---|---|
| `schema.ts` | Erweitern | `CubeDef`, `CubeHierarchy`, `CubeLevel`, `CubeAggregate` (`+ distinctCount`), `CubeDimension` (logische Dimensionen + Legacy-Level-Kompatibilität), `CubeField`. |
| `definition.ts` | Behalten + Erweitern | Bewährtes Parsing (`toNumber`, `toDay`, `readDay`, `readText`, `readNumber`), `distinctCount`-Spalte, `Quarter` + ISO-Woche + `cubeFromDefinition` baut `hierarchies` auf. |
| `time.ts` | **Neu** | Alle Zeit-Hierarchien (`default`: `Jahr`/`Quartal`/`Monat`/`Tag`, `weekly`: `IsoJahr`/`IsoWoche`/`Tag`, `weekday`: `Wochentag`, `legacy_week`: flaches `Zeit` [`hidden: true`]), `resolveRelativeTime`, `matchesTimeFilter`, `shiftTimeMember` / `shiftTimeMemberByUnit`. |
| `fact-index.ts` | **Neu** | Kompakter, spaltenbasierter `CubeIndex` (Dictionary-codierte `Int32Array`-Spalten, `Float64Array`-Kennzahlen, `NONE_MEMBER_KEY`, vorberechnete Hierarchie-Bäume, invertierter Index je `(dim, member)` für schnelle Tupel-Lookups). |
| `expr.ts` | Erweitern | Einheitliche, sichere Formel-Engine (kein `eval`): Arithmetik, Vergleiche, `and`/`or`/`not`, `if()`, `isEmpty()`, `tuple()`, `prevPeriod()`, `shift()`, `parent()`, `cumulative()`, `movingAvg()`, alle bisherigen Mathe-Funktionen, Zyklen- & Tiefenprüfung. |
| `member-expr.ts` | Behalten + Anpassen | Aggregat- und Formel-Mitglieder, an `CubeHierarchy` und `CubeIndex` gekoppelt. |
| `query.ts` + `upgrade.ts` | Erweitern / **Neu** | `cubeQueryV1Schema`, `cubeQueryV2Schema`, `CUBE_LIMITS`, `upgradeQuery`, `prepareCubeQuery`, `querySpec`, `parseQuerySpec`, `pageFilterLine`. |
| `axes.ts` | **Neu** | Auflösung jeder Dimension (All / Level / Members / Drilled / Expand-Baum / Relative Zeit / Berechnete Mitglieder), N-Dim Cross-Join, `Nonempty` auf Rows & kaskadierendes `Nonempty` für Page-Dropdowns. |
| `eval-cell.ts` | **Neu** | Zellkontext-Evaluator (`CellContext = Map<dimKey, MemberCoord>`): Bulk-Pass für reguläre Zellen + on-demand Tupel-/Shift-Evaluator über invertierten Index mit Query-Memoization und Lookup-Budget. |
| `postprocess.ts` | **Neu** | Zeilenfilter (numerisch + Text `matches`/`notMatches`), `Hide empty`, `Top/Bottom N` (+ `All others`), `Order`, `Add calculated` (Statistical, `% of total`, Cumulative, Linear Trend, Time ago, Empty as 0), Totals (deduplizierte Blattmenge + Formel-Neuauswertung), bedingte Zellformatierung. |
| `engine.ts` | **Neu (dünner Orchestrator)** | ~120 Zeilen: verbindet `prepareCubeQuery → CubeIndex → axes → eval-cell → postprocess → CubeResult`. Exportiert zudem `dimensionMembers` und `cascadingPageMembers`. |
| `table.ts` | Erweitern | N-stufiger Spalten- und Zeilenkopf, `Measures` auf Rows/Columns/Pages, Hierarchie-Tiefe & Expand-Metadaten (`+`/`-`), `All others`, Zellformatierungs-Töne. |
| `drillthrough.ts` | Anpassen | Arbeitet gegen v2-Zellkontext (`rows[]`, `columns[]`, `timeFilter`, `(none)`, `Measures` auf beliebiger Achse), unverändert hinter `cubeScope` ohne `ignore`-Spalten. |
| `live-facts.ts`, `resolve.ts`, `run.ts`, `guard.ts`, `api.ts`, `mdx.ts` | Behalten + Anpassen | `live-facts.ts` cached zusätzlich den `CubeIndex` im selben LRU (max 32). `resolve.ts` behält `cubeScope` als unumgehbare Server-Schranke und liefert zusätzlich kaskadierende Page-Optionen & Level-Zähler. |

### Datenfluss & 8-stufige Auswertungsreihenfolge (an eazyBI ausgerichtet)

```mermaid
flowchart TD
    A["Input: CubeQuery (v1 / v2 / MDX)"] --> B["1. Prepare: upgradeQuery + Schema/Limit-Check + AST-Compile"]
    B --> C["2. CubeIndex aus LRU-Cache (serverseitig durch cubeScope gefiltert)"]
    C --> D["3. Page-Selection & TimeFilter → Page-Row-Mask (Bitmaske über N Fakten)"]
    D --> E["4. Achsen-Auflösung (Rows & Columns, inkl. Measures) + Cross-Join + Nonempty"]
    E --> F["5. Text-Row-Filter (Label) → Zellauswertung im Zellkontext (Bulk + Tupel/Shift) → Maß-Row-Filter"]
    F --> G["6. Hide Empty (leere Zeilen/Spalten nach Formelberechnung ausblenden)"]
    G --> H["7. Top/Bottom N (+ All others) → Order → Limit → Add Calculated (sichtbare Zeilen)"]
    H --> I["8. Totals (deduplizierte Blattmenge + Formel neu auswerten) + Cell Formatting → CubeResult"]
    I --> J["cubeTable (table.ts) → CubeView / CSV"]
```

*Hinweis zu relativen Zeiträumen:* Alle Presets (`last_30_days`, `last_4_weeks`, `last_12_months`) rechnen inklusiv bis zur laufenden Periode (`[ref - (N - 1) Einheiten .. ref]`), mit injizierbarem `today` (Server: aktueller Tag in `Europe/Berlin`, Beispielquelle `sample`: `SAMPLE_TODAY` gemäß Frage 1). Bei mehrfach gewählten regulären/Aggregat-Seitenfiltern aggregiert die Engine über deren Faktenvereinigung (Quoten und Ø bleiben exakt); bei Formel-Mitgliedern im Seitenfilter wertet der Zellkontext die Formel über die referenzierten Seitenmitglieder aus.

#### Zentrale Engine-Typen (Skizze)

```ts
/** Ein aufgelöstes Element auf einer Achse (inkl. Hierarchie-Baum-Metadaten für +/-). */
export interface AxisMember {
  dim: string;
  hierarchy: string;
  key: string;             // z. B. "__ALL__", "2026", "Nov 2026", "__NONE__", "cm_dringend", "rel:last_30_days"
  path: string;            // eindeutiger Pfad im Baum, z. B. "Jahr:2026/Monat:Nov 2026"
  label: string;
  level: string;
  depth: number;           // 0 = Wurzel (für Einrückung in der Tabelle)
  expandable: boolean;     // hat Kinder in der Hierarchie
  expanded: boolean;       // aktuell aufgeklappt
  kind: "all" | "regular" | "none" | "calc_agg" | "calc_formula" | "relative" | "measure" | "others";
  /** Indizes der zugehörigen Blatt-Mitglieder im CubeIndex (für O(1)-Rollup & Deduplizierung). */
  leafMemberIds?: Int32Array;
}

/** Eine Zeile oder Spalte nach Cross-Join (Kombination aus 0..4 Dimensionen). */
export interface AxisTuple {
  key: string;
  members: AxisMember[];   // parallel zu axisFields
  isSynthetic: boolean;    // true bei Formel-Mitglied oder "All others"
}

/** Zellkontext für die Auswertung einer Formel: Bindung je Dimension + aktive Kennzahl. */
export interface CellContext {
  measure: string;
  bindings: ReadonlyMap<string, AxisMember>; // Row ∪ Col ∪ Page (nicht gebundene Dims = All)
  rowIndex?: number;       // für cumulative()/movingAvg() auf der aktiven Achse
}
```

### Leistung, Caching & Komplexität

| Größe | Heutige Engine (`engine.ts` + `definition.ts`) | Neue Engine (`fact-index.ts` + Pipeline) |
|---|---|---|
| **Index-Aufbau** (einmal pro Quelle/Team-Scope) | `O(N × M)` Objekte + duplizierte `dims`-Maps (~60 MB bei 50k Zeilen) | `O(N × (D + M))` in typisierten Arrays (`Int32Array`/`Float64Array`, ~6 MB bei 50k Zeilen), im LRU-Cache (`live-facts.ts`, max. 32 Einträge) |
| **Page-Maske + Bulk-Aggregation** | `O(N × M)` String-Map-Lookups pro Query | `O(N_masked)` Integer-Array-Scan ohne String-Allokation im Hot-Loop (< 3 ms bei 50k Zeilen) |
| **Tupel- / Shift-Lookups in Formeln** | nicht möglich | `O(min_bucket_size)` über Schnittmenge der invertierten `Int32Array`-Listen, pro Query memoisiert, hart gedeckelt auf `maxTupleLookups = 50.000` |
| **Totals nach Filter / Top N / Expand** | Monoid-Merge `O(rows × cols)` (bricht bei Parent+Kind-Überlappung) | Deduplizierte Blatt-Bitmaske (pro `dim` Vereinigung der Blatt-IDs sichtbarer regulärer Knoten) → `O(visibleLeaves × cols)` Monoid-Merge (bei `distinctCount`: Bitset-Union), dann Formel-Neuauswertung |
| **Kaskadierende Page-Dropdowns** | nicht vorhanden | `O(P × N_masked)` (max. 8 Page-Filter): ein Pass sammelt pro Position `i` alle Member-IDs, die Filter `0..i-1` passieren |

### Sichere Formelsprache (Erweiterung von `expr.ts`, ohne `eval`)

Alle bisherigen Formeln bleiben unverändert gültig. Neu hinzu kommen rein deklarative Konstrukte:

| Kategorie | Syntax-Beispiel | Semantik & Sicherheitsgrenze |
|---|---|---|
| **Tupel (Kennzahl an bestimmtem Mitglied)** | `tuple(eingang, Prioritaet="Kritisch")` · `tuple(eingang, Prioritaet=ALL)` | Überschreibt im aktuellen `CellContext` nur die genannten Dimensionen; ungenannte Dimensionen behalten den Wert der aktuellen Zelle (sonst `All`). Max. 6 Dimensionspaare; alle Dimensions-Keys werden beim Parsen gegen `CubeDef` geprüft. |
| **Zeitversatz** | `prevPeriod(eingang)` · `shift(eingang, -1)` · `shift(eingang, "Monat", -1)` · `shift(eingang, "Jahr", -1)` | Verschiebt die aktive Zeit-Koordinate in derselben Hierarchie (oder der benannten Ebene) um `offset ∈ [-366, 366]`. Ohne Zeit-Dimension im Kontext → `null`. |
| **Hierarchie-Elternteil** *(Ergänzung ggü. SKILL.md)* | `parent(eingang, Time)` | Wertet am direkten Elternknoten der genannten Hierarchie aus (z. B. `% of parent` = `eingang / parent(eingang, Time) * 100`). Am `All`-Knoten → `ALL`. |
| **Bedingungen & Vergleiche** | `if(eingang > 0 and not isEmpty(geschlossen), geschlossen / eingang * 100, 0)` | Vergleichsoperatoren `=`, `!=`, `<`, `<=`, `>`, `>=`; Logik `and`, `or`, `not`; `isEmpty(x)`. `if(cond, a, b)` wertet **short-circuit** nur den aktiven Zweig aus (Division durch 0 sicher abfangbar). |
| **Kumulation & Gleitender Ø** *(`movingAvg`: Ergänzung ggü. SKILL.md)* | `cumulative(eingang) - cumulative(geschlossen)` · `movingAvg(eingang, 4)` | Läuft entlang der aktiven Zeit- bzw. innersten Zeilenachse innerhalb der aktuellen äußeren Gruppe (`n ∈ [1, 52]`). Ermöglicht u. a. den klassischen eazyBI-Bestandsverlauf. |
| **Mathe-Allowlist (erweitert)** *(`floor`/`ceil`: Ergänzung)* | `abs`, `min`, `max`, `round`, `floor`, `ceil`, `coalesce`, `nonzero`, `clamp` | Bewährte Allowlist aus `expr.ts:18` + `floor`/`ceil`. Kein `eval`, kein `Function`, kein Property-Zugriff, AST-Tiefe ≤ 16, Zyklenprüfung bei Compile + Laufzeit-Guard. |

---

## 4. Kärtchen, Editor & Ergebnistabelle (Interaktionsdesign)

Alle Editor-Texte bleiben Englisch (`CLAUDE.md:746`). Alle Farben kommen aus den bestehenden CSS-Variablen in `globals.css` (netcup + Anexia, Dark + Light, kein Tailwind, kein Hardcoded-Hex). Keine `→ Rows`-Buttons; keine Zone ist Standard.

### Gesamtlayout des Builders (Struktur bleibt erhalten)

- **Oben (volle Breite)**: Card `Dimensions` mit kompaktem Suchfeld in der Kopfleiste (rechts) und den noch nicht verwendeten Dimensionen. Sobald eine Dimension platziert ist, verschwindet sie aus `Dimensions` (auch `Time` – eine logische Dimension, keine 5 Einzel-Ebenen mehr!).
- **Links (`rb-side`, sticky, ~300–320 px)**:
  - `Page filters` (Kopfleiste trägt neu den **`Nonempty`-Switch**, der die Page-Dropdowns von links nach rechts kaskadiert; leer: `"Drag here if needed"`).
  - `Rows` (Kopfleiste trägt **`Nonempty`-Switch**; leer: `"Drag here if needed"`).
- **Rechts (`rb-main`)**:
  - `Columns` (leer ohne weitere Dimensionen: neben `Measures` subtiler Hinweis `"Drag here if needed"`). **`Measures` ist standardmäßig hier, kann aber nach `Rows` oder `Page filters` gezogen/verschoben werden.**
  - **Toolbar** + **Active-Filter-Chips-Zeile** (bei aktiven Filtern/Top N/Zeitfilter).
  - **Ergebniskarte**: Page-Filter-Dropdowns oben, darunter Tabelle/Diagramm (`CubeView`).

### Zustand 1: Freies Kärtchen in `Dimensions`

```
┌─────────────┐
│ ▸ Queue     │   ← Ziehen (ab 6 px): Drag & Drop in Page filters / Rows / Columns
└─────────────┘
    │ Klick / Enter / Space (ohne Ziehen) → gleichberechtigtes 3-Zonen-Menü (WCAG 2.5.7):
    ▼
┌───────────────────────────┐
│  Place “Queue” in         │
│  ┌─────────────────────┐  │
│  │  Page filters       │  │   ← alle drei Zonen optisch & funktional gleichwertig
│  │  Rows               │  │   ← KEIN Default, KEIN "→ Rows"-Button auf dem Kärtchen
│  │  Columns            │  │
│  └─────────────────────┘  │
└───────────────────────────┘
```

- **Tastatur**: `Tab` erreicht jedes Kärtchen → `Enter`/`Space` öffnet das 3-Zonen-Menü → `↑`/`↓` wählt die Zone → `Enter` platziert das Kärtchen dort und verschiebt den Fokus auf das platzierte Kärtchen (`aria-live="polite"` meldet z. B. `"Queue placed in Columns"`). `Escape` schließt das Menü und stellt den Fokus wieder her.

### Zustand 2: Platziertes Dimensionskärtchen – zugeklappt (`Rows`, `Columns`, `Page filters`)

```
┌───────────────────────────┐
│ ▸ Time             ⋮  ×   │   ← Kein Mitgliederzähler im Kopf (SKILL.md Abschn. 2)
└───────────────────────────┘
```

- **Klick auf Kopf** (Dreieck oder Name): klappt das Kärtchen **an Ort und Stelle (in-place)** in seiner Zone auf (kein schwebendes Popover!). Maximal ein Kärtchen pro Seite gleichzeitig aufgeklappt (hält die Höhe übersichtlich).
- **Ziehen am Kopf**: verschiebt das Kärtchen in der Zone (Reihenfolge) oder in eine andere Zone (bzw. zurück in `Dimensions` zum Entfernen).
- **`⋮`-Button** (dezent, bei Hover & Tastaturfokus sichtbar, `aria-label="Move Time"`): WCAG-2.5.7-Alternative für Platzierte – `Move to Rows` / `Move to Columns` / `Move to Page filters` (jeweils die anderen Zonen), `Move up/down` bzw. `Move left/right` (wenn > 1 Kärtchen in der Zone), `Remove`.
- **`×`-Button**: entfernt das Kärtchen aus **dieser** Zone (falls es zusätzlich als Page filter aktiv ist, bleibt es dort bestehen).

### Zustand 3: Platziertes Dimensionskärtchen – aufgeklappt (IN PLACE, exakte eazyBI-Anatomie)

Beispiel: `Time` in `Rows` (mit Standard-Hierarchie + `Weekly`-Hierarchie, **ohne** Hierarchie-Dropdown!):

```
┌────────────────────────────────────────────────────────┐
│ ▾ Time                                          ⋮  ×   │  ← 1. Header (kein Zähler)
├────────────────────────────────────────────────────────┤
│ Select individual members                              │  ← 2. Individuelle Auswahl
│  [All Time]  [Current month]  [Previous month]         │     Default-Hierarchie (ohne Label)
│  [Last 12 months]  [Last 30 days]                      │     Chips sind additiv togglebar
│  [Current year]  [Previous year]                       │     (aktiv = --link hervorgehoben)
│  [Peak weeks =] edit   [🔖 Nov 2026 ×]                 │     Calc-Chips + Lesezeichen-Chips
│                                                        │
│  Weekly                                                │     2. Hierarchie als Unterblock
│  [Current week]  [Previous week]  [Last 4 weeks]       │     (Klick wechselt Hierarchie!)
│                                                        │
│  Define new calculated member · Search and bookmark    │     Aktions-Links
│  ┌──────────────────────────────────────────────────┐  │
│  │ 🔍 Search members…                               │  │     Suche → Treffer anklicken
│  └──────────────────────────────────────────────────┘  │     = bookmarken & auswählen
├────────────────────────────────────────────────────────┤
│ All hierarchy level members                            │  ← 3. Ganze Ebene (ersetzt Auswahl!)
│ Select all members at level                            │
│  [Year 1]  [Quarter 2]  [Month 4]  [Day 112]           │     Default-Hierarchie (Zahlen tabular)
│  Weekly                                                │
│  [Year 1]  [Week 16]  [Day 112]                        │     Weekly-Hierarchie
│  Weekday  *(Projekt-Erweiterung ggü. SKILL.md)*        │
│  [Weekday 7]                                           │     Flache Wochentags-Ebene (Alt-Reports)
├────────────────────────────────────────────────────────┤
│ Drill into or expand                                   │  ← 4. Alle Gewählten drillen/aufklappen
│  [Quarter]  [Month]  [Day]                             │     Ebenen der aktiven Hierarchie
│  [Expand all]  [Collapse all]                          │
├────────────────────────────────────────────────────────┤
│ [ Page filters ]  (aktiv hervorgehoben wenn in Pages)  │  ← 5. Fuß (nur in Rows/Columns)
└────────────────────────────────────────────────────────┘
```

- **Verhaltensregeln** (exakt nach `SKILL.md` Abschn. 2):
  - **Sektion 2 (Chips)**: Klick toggelt additiv. Abwählen eines aufgeklappten `All`- oder berechneten Mitglieds entfernt nur diese Elternzeile und behält ihre Kinder (`hiddenParents`).
  - **Sektion 3 (Ebenen-Buttons)**: Klick **ersetzt** die Auswahl durch alle Mitglieder dieser Ebene (`mode: "level"`) und wechselt bei Klick auf einen anderen Hierarchie-Unterblock automatisch auf diese Hierarchie (für Achse + Seitenfilter gemeinsam).
  - **Sektion 4 (Drill into / Expand)**: Ebenen-Buttons setzen `drilledLevel` für alle aktuell gewählten Mitglieder; `Expand all` / `Collapse all` klappen den Baum in der Tabelle auf/zu. Einzelnes `+`/`-` geschieht ausschließlich in der **Ergebnistabelle**.
  - **Sektion 5 (Fuß)**: Button `Page filters` (`aria-pressed`) fügt die Dimension zusätzlich zu `Page filters` hinzu bzw. entfernt sie dort (erscheint nicht, wenn das Kärtchen selbst in `Page filters` sitzt).
  - **Flache Dimensionen** (z. B. `Queue`, 1 Ebene): Sektion 3 zeigt einen Button `[Queue 4]`, Sektion 4 („Drill into or expand“) entfällt.

### Zustand 4: `Measures`-Kärtchen (Standard in `Columns`, verschiebbar, nicht entfernbar)

```
Zugeklappt:                               Aufgeklappt (in-place in Columns / Rows / Pages):
┌──────────────────────┐                  ┌────────────────────────────────────────────────────┐
│ ▸ Measures         ⋮ │  (kein ×!)       │ ▾ Measures                                       ⋮ │
└──────────────────────┘                  ├────────────────────────────────────────────────────┤
                                          │ ┌────────────────────────────────────────────────┐ │
                                          │ │ 🔍 Filter measures by name                     │ │
                                          │ └────────────────────────────────────────────────┘ │
                                          │ Selected (drag or ← → to reorder)                  │
                                          │  [⋮⋮ Eingang ×]  [⋮⋮ Geschlossen ×]  [⋮⋮ Saldo ×]  │
                                          │                                                    │
                                          │ ▾ Predefined                                       │
                                          │  [Eingang*] [Geschlossen*] [Wiedereröffnet]        │
                                          │  [Ø Erstantwortzeit] [Ø Lösungszeit]               │
                                          │ ▾ User defined (calculated)                        │
                                          │  [Saldo* =] show  [Schließquote =] show            │
                                          │  [Reopen-Quote =] show                             │
                                          │ ▾ Report specific                                  │
                                          │  [Anteil Kritisch =] edit                          │
                                          │                                                    │
                                          │ Define new report specific calculated measure      │
                                          └────────────────────────────────────────────────────┘
```

- **Nicht entfernbar**: Kein `×` im Kopf; Abwählen der letzten verbliebenen Kennzahl im Panel ist verhindert (Hinweis: `"A report needs at least one measure."`).
- **Verschiebbar**: Per Drag & Drop oder über `⋮` (`Move to Rows`, `Move to Page filters`, `Move to Columns`).
- **Spaltenreihenfolge**: Entspricht der Auswahlreihenfolge; änderbar durch Ziehen der Spaltenköpfe in der Ergebnistabelle (`SKILL.md:97-98`) sowie barrierefrei per Tastatur/Drag im `Selected`-Streifen *(Projekt-Erweiterung ggü. `SKILL.md` für WCAG-2.5.7-Konformität)*.

### Zustand 5: Seitenfilter-Dropdown über dem Ergebnis (`PageFilterButton.tsx`)

```
[ Time: All Time ▾ ]   [ Team: Team Technical ▾ ]   [ Queue: 2 selected ▾ ]
                            │
                            ▼
                  ┌──────────────────────────────────┐
                  │ 🔍 Search…  (ab ≥ 20 Mitgliedern)│
                  ├──────────────────────────────────┤
                  │  ● All Time                      │  ← Tree mit +/- in gleicher Hierarchie
                  │  ▾ ○ 2026                        │
                  │     ▸ ○ Q1 2026                  │
                  │     ▾ ○ Q4 2026                  │
                  │        ○ Okt 2026                │
                  │        ○ Nov 2026                │
                  │  ───                             │
                  │  ○ Last 30 days                  │  ← Relative & berechnete Mitglieder
                  │  ○ Peak weeks =                  │
                  ├──────────────────────────────────┤
                  │ [ single ] | [ multiple ]        │  ← single Default (schließt bei Klick)
                  └──────────────────────────────────┘     multiple = Checkboxen, bleibt offen
```

- **Nonempty-Kaskade**: Ist `Nonempty` in der `Page filters`-Zone aktiv, blendet jedes Dropdown Mitglieder aus, die unter den Auswahlen der **links davor** stehenden Seitenfilter keine Daten haben (Hinweiszeile am Listenende: `"Filtered by Nonempty"`).

### Anpassungen an `HeaderMenu.tsx`, `CellMenu.tsx`, Toolbar & `CubeView.tsx`

| Element | Änderungen gegenüber heute |
|---|---|
| **Toolbar (`ReportBuilder.tsx`)** | Neu: **`Hide empty`**-Dropdown (`Hide empty rows`, `Hide empty columns`), **`Total`**-Dropdown (`Total rows`, `Total columns` – ersetzt den bisherigen Columns-Switch), **`Freeze header`**-Toggle. Darunter **Active-Filter-Chips** (für `timeFilter`, `rowFilters`, `top` inkl. **`All others`**-Toggle-Chip, `hideEmpty`). |
| **Member Header Menu (`HeaderMenu.tsx`)** | Neu auf **Zeilen- UND Spaltenmitgliedern** (heute nur Zeilen). Einträge: `Drill into <nächste Ebene>`, `Drill into level ▸`, `Drill across ▸`, `Select this`, `Bookmark` / `Remove bookmark`, `Remove`, `Filter time…` (nur Time: exakt oder relativ „between“), `Rename label…`, `Cell formatting…`. Inline `+`/`-`-Button direkt in der Tabellenzelle neben dem Mitgliedsnamen. |
| **Measure Header Menu (`HeaderMenu.tsx`)** | `Add calculated ▸` erweitert um: `Statistical ▸` (`Average`, `Median`, `Min`, `Max`), `% of total`, `Cumulative sum`, `Linear trend`, `Time ago ▸` (`Previous period` / `Month ago` / `Year ago` jeweils Wert, Änderung, Änderung %), `Empty as 0`. `Filter rows ▸` ergänzt um Text-Operatoren (`matches`, `not matches`) auf Zeilenköpfen. `Top/Bottom rows ▸` ergänzt um `All others`. Neu: `Cell formatting…`. |
| **Cell Menu (`CellMenu.tsx`, neu)** | Klick auf eine Datenzelle öffnet kompaktes Menü: `Drill through (source rows)`, `Drill into <row member>`, `Drill into <col member>`, `Drill across ▸`. |
| **`FormulaDialog.tsx`** | Seitenleiste erweitert um: **Dimensions & Tuples** (Klick fügt `tuple(measure, Dim="Member")` ein), **Time & Logic** (`if(,,)`, `prevPeriod()`, `shift()`, `parent()`, `cumulative()`, `isEmpty()`), erweitertes **Formatting**-Dropdown (Integer, Decimal, Integer %, Decimal %, Duration h, Duration d, Duration h:m, Date). |
| **Zustände (Leer / Viele / Suche)** | Leer: Zone zeigt `"Drag here if needed"`, Ergebnis zeigt Handlungshinweis. Viele Mitglieder (> 50): Kärtchen-Suche zeigt erste 30 Treffer + Hinweis `"N more – refine search"`, Ebenen-Buttons zeigen exakte Gesamtzahl (`Customer 2.981`). Suche ohne Treffer: `"No members match “…”"` + `Clear`-Link. |
| **Accessibility & Motion** | Alle Buttons nativ `<button type="button">`, `aria-expanded`/`aria-controls` an Kärtchen & `+`/`-`, `aria-pressed` an Chips, Fokus-Rückgabe nach Popover/Dialog, `:focus-visible`-Ring über `--link`. Keine Layout-Animationen (`height`/`width`), nur Compositor-/Farb-Übergänge mit `--dur-fast` (`160ms`) und `--ease-out`, `prefers-reduced-motion` respektiert. |

### Komponenten-Inventar (15c)

| Aktion | Dateien unter `src/components/report/` |
|---|---|
| **Entfallen** | `TimeGroupTile` (in `DimensionTile.tsx`), `TimeLevelRow` (in `DimensionTree.tsx`), schwebendes `.eb-dimpop`-Mitglieder-Popover in `ReportBuilder.tsx`. |
| **Neu** | `builder/UnusedDimensionTile.tsx`, `builder/DimensionCard.tsx`, `builder/MeasuresCard.tsx`, `builder/CellMenu.tsx`, `builder/TimeFilterDialog.tsx`, `builder/CellFormatDialog.tsx`. |
| **Anpassen** | `builder/ReportBuilder.tsx`, `builder/DimensionTile.tsx` (nur noch `DropZone`, `ListDrop`, `Switch`, `TileGhost`), `builder/MeasuresPanel.tsx`, `builder/PageFilterButton.tsx`, `builder/HeaderMenu.tsx`, `builder/FormulaDialog.tsx`, `builder/model.ts`, `builder/measures.ts`, `builder/icons.tsx`, `CubeView.tsx`, `src/app/(analyze)/reports/reports.css`. |
| **Unverändert behalten** | `builder/Dialog.tsx`, `builder/Popover.tsx`, `builder/DrillThroughDialog.tsx`, `builder/MemberFormulaDialog.tsx`, `builder/NameDialog.tsx`, `builder/csv.ts`, `builder/useHistory.ts`, `ReportEditorShell.tsx`. |

---

## 5. Bewusste Abgrenzung & spätere Ausbaustufen

### Bewusst NICHT übernommen (dauerhaft ausgeschlossen)

| Thema | Begründung |
|---|---|
| **Freies MDX / Mondrian-Engine** | Sicherheits- und Architekturprinzip (`CLAUDE.md`, `SKILL.md` Abschn. 8): validiertes JSON + sichere AST-Formelsprache ohne `eval` genügen für identische Reports ohne Angriffsfläche. Legacy-MDX (`mdx.ts`) bleibt rein als Read-only-Bridge für Alt-Reports. |
| **eazyBI-Optik / Tailwind / fremde UI-Bibliotheken** | Verbindliche Design-Vorgabe (`CLAUDE.md`): netcup & Anexia CSS-Tokens in `globals.css`, Plain CSS (`.rb-`, `.eb-`, `.cube-`), keine Hardcoded-Farben. |
| **Jira-/Agile-Spezifika & Gantt-Diagramm** | Projekt ist eine allgemeine Analytics-Plattform für TiDi, CSV und API-Quellen – keine Jira-Dimensionen (Sprints, Epics, Story Points). |
| **Benutzerdefiniertes JavaScript im Mapping** | Serverseitige Code-Ausführung ist per `CLAUDE.md:738` explizit ausgeschlossen (nur deklarative Wert-Transformationen). |
| **Clientseitige Fakten-Aggregation** | `cubeScope` (Personenbezug nach Team-Rolle) bleibt strikt serverseitig in `resolve.ts`; Rohfakten verlassen den Server nie. |

### Bewusst als spätere Ausbaustufe (Architektur in 15b/15c vorbereitet)

1. **Per-Measure Drill** (`Drill into` nur für eine einzelne Kennzahlspalte – `SKILL.md:119,172`): benötigt Spalten-heterogene Unterebenen; in `AxisTuple` später als per-measure Override nachrüstbar.
2. **Cube-weite User-defined Calculated Measures/Members im Datenmodell-UI (`/data`)**: das Kärtchen trennt `User defined` (aus Cube-Definition) und `Report specific` bereits heute; ein eigenes Editor-UI für globale berechnete Mitglieder folgt nach Bedarf.
3. **Interaktive Page-Filter in fertigen Reports & Dashboards**: heute read-only `pageLine`; mit `v2` (`dimensions[d].page`) lässt sich ein interaktiver Leser-Filter später ohne Query-Umbau ergänzen.
4. **PostgreSQL-Speicherung der Cubes/Quellen** & **externe Drill-through-Links** (z. B. ins TiDi-Ticket) – bereits als offene Punkte in `docs/datenmodell.md` vermerkt.
5. **Freie Custom-Format-Patterns** (z. B. `#,##0.00 €`) über die vordefinierten Formate (`integer`, `decimal`, `intPercent`, `decPercent`, `duration*`, `date`) hinaus.

---

## 6. Umsetzungsplan für Runde 15b und Runde 15c

### Runde 15b: Engine, Datenmodell und Abfragemodell v2 (abgeschlossen, ohne Editor-UI-Umbau)

| Schritt | Status | Umfang | Betroffene Dateien | Beweisende Checks |
|---|---|---|---|---|
| **15b.1** | **Fertig** | **Checks zuerst schreiben** (handgerechnete 8-Zeilen-Fixture + v1-Paritäts-Checks auf `sampleRows`) | `scripts/olap-v2-check.ts`, `package.json` (`olap2:check`) | Alle 20 Konzept-Checks + 15b-3-Erweiterungen aktiv (`offen: 0`). |
| **15b.2** | **Fertig** | **Zeit- & Hierarchiemodell + `distinctCount`** (`Quarter`, ISO-Wochen, `default`/`weekly`/`weekday`/`legacy_week`, relative Presets, `timeFilter`, `shiftTimeMember`) | `src/lib/cube/time.ts`, `schema.ts`, `definition.ts`, `api.ts` | `time:check`, `olap:check`, `olap2:check`. |
| **15b.3** | **Fertig** | **Spaltenbasierter `CubeIndex`** (Dictionary-Arrays, `(none)`-Zweig, Hierarchie-Bäume, invertierter Index, LRU-Integration) | `src/lib/cube/fact-index.ts`, `live-facts.ts`, `resolve.ts` | `olap2:check` (Index-Parität, `(none)`, `distinctCount`). |
| **15b.4** | **Fertig** | **Abfragemodell v2 & `upgradeQuery`** (`cubeQueryV2Schema`, `CUBE_LIMITS`, reine Upgrade-Funktion + `isCubeQueryV2`, `prepareCubeQuery`, `pageFilterLine`) | `src/lib/cube/query.ts`, `src/lib/cube/upgrade.ts`, `guard.ts`, `spec.ts` | `builder:check`, `guard:check`, `golden:v1`, `olap2:check`. |
| **15b.5** | **Fertig** | **Erweiterte sichere Formelsprache** (`tuple`, `prevPeriod`, `shift`, `parent`, `if`, Vergleiche, Logik, `isEmpty`, `cumulative`, `movingAvg`, `floor`, `ceil`) | `src/lib/cube/expr.ts`, `member-expr.ts` | `cube:check`, `engine:check`, `olap2:check`. |
| **15b.6** | **Fertig** | **Modulare Engine-Pipeline** (`axes.ts`, `eval-cell.ts`, `postprocess.ts`, schlanker Orchestrator `engine.ts`) | `src/lib/cube/axes.ts`, `eval-cell.ts`, `postprocess.ts`, `engine.ts` | `builder:check`, `engine:check`, `olap:check`, `cube:check`, `golden:v1`, `olap2:check`. |
| **15b.7** | **Fertig** | **N-stufiges Tabellenlayout, `CubeView`/`csv.ts`/`reports.css`, Drill-through & Hierarchie-Navigation auf v2, APIs & AI-Chat** | `src/lib/cube/table.ts`, `drillthrough.ts`, `hierarchy.ts`, `api.ts`, `resolve.ts`, `guard.ts`, `CubeView.tsx`, `csv.ts`, `reports.css`, `DrillThroughDialog.tsx`, `src/app/api/cubes/*`, `src/app/api/mdx/execute/route.ts`, `src/lib/report/editor/builder/spec.ts`, `src/lib/dashboard/*`, `src/lib/report/reader.ts`, `src/lib/report/ai/*`, `ReportChat.tsx`, `CLAUDE.md`, `docs/datenmodell.md` | `table:check`, `engine:check`, `guard:check`, `olap2:check`, `golden:v1`, `typecheck`, `lint`, `build`. |

### Runde 15c: eazyBI-Dimensionskärtchen, Editor & Ergebnistabelle

| Schritt | Umfang | Betroffene Dateien | Beweisende Checks |
|---|---|---|---|
| **15c.1** | **Reines Editor-Modell v2** (`model.ts`, `measures.ts` für v2-Achsen, `Measures`-Verschiebung, Ebenen-/Chip-/Bookmark-/Expand-Aktionen, `timeFilter`, `All others`, `cellFormats`) | `src/components/report/builder/model.ts`, `measures.ts`, `scripts/builder-v2-check.ts` (neu) | `builder:check`, `builder-v2-check.ts` (alle Zonen-/Kärtchen-Zustandsübergänge ohne DOM). |
| **15c.2** | **Freie Kärtchen & In-place-Dimensionskärtchen** (kein `→ Rows`, gleichberechtigtes 3-Zonen-Menü, eazyBI-Kärtchen mit Sektionen 1–4 + Fuß `Page filters`, Multi-Hierarchie-Unterblöcke, Suche & Bookmarks) | `UnusedDimensionTile.tsx` (neu), `DimensionCard.tsx` (neu), `DimensionTile.tsx`, `DimensionTree.tsx` (Entfernen von `TimeLevelRow`) | `typecheck`, `lint`, Sichtprüfung Dark/Light + Tastatur-Tab-Durchlauf. |
| **15c.3** | **`Measures`-Kärtchen & Seitenfilter-Dropdowns** (`Measures` verschiebbar, Gruppen Predefined/User defined/Report specific, erweitertes `FormulaDialog`; `PageFilterButton` als Hierarchie-Baum + kaskadierendes `Nonempty`) | `MeasuresCard.tsx` (neu), `MeasuresPanel.tsx`, `FormulaDialog.tsx`, `PageFilterButton.tsx` | `typecheck`, `lint`, Sichtprüfung `Measures` in Columns/Rows/Pages + kaskadierendes Nonempty. |
| **15c.4** | **Ergebnistabelle, Menüs & Toolbar** (Inline `+`/`-` in `CubeView.tsx`, Spaltenmitglied-Menü, `CellMenu`, `TimeFilterDialog`, `CellFormatDialog`, Toolbar mit `Hide empty`, `Total`, `Freeze header`, Active-Filter-Chips, `All others`) | `ReportBuilder.tsx`, `HeaderMenu.tsx`, `CellMenu.tsx` (neu), `TimeFilterDialog.tsx` (neu), `CellFormatDialog.tsx` (neu), `CubeView.tsx`, `reports.css` | `table:check`, `typecheck`, `lint`, `build`, Browser-Verifikation (Dark/Light, netcup/Anexia). |
| **15c.5** | **Doku-Update** | `docs/datenmodell.md`, `CLAUDE.md` | Konsistenzprüfung gegen alle neuen Dateien/Skripte. |

### Neue Checks mit handgerechneten Sollwerten (`scripts/olap-v2-check.ts`)

**Deterministische 8-Zeilen-Fixture (`FIXTURE_ROWS`, Referenzdatum `today = "2026-02-15"`, Sonntag KW 7):**

| # | `team` | `queue` | `prio` | `assignee` | `eingang_am` | `geschlossen_am` | `loesung_h` |
|---|---|---|---|---|---|---|---|
| 1 | `tech` | `VPS` | `Kritisch` | `User A` | `2025-12-30` (Di, Q4 2025, ISO `2026-W01`) | `2025-12-31` | `10` |
| 2 | `tech` | `VPS` | `Hoch` | `User A` | `2026-01-05` (Mo, Q1 2026, ISO `2026-W02`) | `2026-01-06` | `20` |
| 3 | `tech` | `Web` | `Kritisch` | `User B` | `2026-01-12` (Mo, Q1 2026, ISO `2026-W03`) | `2026-01-14` | `30` |
| 4 | `tech` | `Web` | `Normal` | `""` | `2026-01-20` (Di, Q1 2026, ISO `2026-W04`) | `""` | `""` |
| 5 | `basic` | `Billing` | `Hoch` | `User C` | `2026-01-25` (So, Q1 2026, ISO `2026-W04`) | `2026-01-26` | `40` |
| 6 | `basic` | `Billing` | `Normal` | `User C` | `2026-02-02` (Mo, Q1 2026, ISO `2026-W06`) | `2026-02-03` | `12` |
| 7 | `basic` | `Account` | `Kritisch` | `User D` | `2026-02-05` (Do, Q1 2026, ISO `2026-W06`) | `2026-02-05` | `8` |
| 8 | `tech` | `VPS` | `Normal` | `""` | `2026-02-10` (Di, Q1 2026, ISO `2026-W07`) | `""` | `""` |

*(Kennzahlen: `eingang` [sum], `geschlossen` [sum], `loesung_avg` [avg, 1 Dez.], `schliessquote = geschlossen / eingang * 100` [%, 1 Dez.], `bearbeiter_distinct` [distinctCount auf `assignee`].)*

| Check-Name | Geprüfte Regel | Exakter handgerechneter Sollwert |
|---|---|---|
| `v2.hier.default_vs_weekly` | `2025-12-30` liegt unter `Default` in `2025 / Q4 2025 / Dez 2025`, unter `Weekly` in `ISO 2026 / 2026-W01` (kein Straddling) | Default-Jahre: `2025=1`, `2026=7`, Total `8`; Weekly-ISO-Jahre: `2026=8` (`W01=1, W02=1, W03=1, W04=2, W06=2, W07=1`), Total `8`. |
| `v2.hier.none_branch` | Fehlende Dimensionswerte gehen in `(none)`, kein stiller Datenverlust | Rows=`assignee`: `User A=2`, `User B=1`, `User C=2`, `User D=1`, `(none)=2`, Total `8`. |
| `v2.hier.expand_no_double_count` | Aufgeklappter Elternknoten + Kinder auf einer Achse verfälschen Total nicht | `All Time (8)`, `2025 (1)`, `2026 (7)`, `Q1 2026 (7)`, `Jan 2026 (4)`, `Feb 2026 (3)` → Total = `8` (nicht `30`). |
| `v2.hier.deselect_expanded_parent` | `hiddenParents: ["__ALL__"]` blendet `All Time` aus und behält Kinder | Zeilen `2025 (1)`, `2026 (7)`, Total `8`. |
| `v2.measures.on_rows` | `Measures` auf Rows, `Time` (Monat) auf Columns + Total-Spalte | `Eingang: [1, 4, 3 \| 8]`, `Geschlossen: [1, 3, 2 \| 6]`, `Schließquote: [100, 75, 66.7 \| 75]`. |
| `v2.measures.on_pages` | `Measures` in Page filters (gewählt: `loesung_avg`), `Queue × Prioritaet` | `VPS × Kritisch = 10`, `VPS × Hoch = 20`, `VPS Total = 15`, Grand Total = `20`. |
| `v2.axes.multi_dim_columns` | 2 Spaltendimensionen + `Measures` (`Team × Prioritaet × Measures`) & 3 Zeilendimensionen (`Queue × assignee × Jahr`) | Summe aller Zellen = `8`; 3-stufige Spaltengruppen (`Team / Priorität / Measures`) ohne Grid-Fehler in `cubeTable`. |
| `v2.time.relative_presets` | Relative Zeit-Chips inklusiv zu `2026-02-15` | `current_month=3`, `prev_month=4`, `last_30_days=5` (`01-17..02-15`), `last_12_months=8`, `current_year=7`, `prev_year=1`, `current_week=1`, `prev_week=2`, `last_4_weeks=5`. |
| `v2.time.filter_between` | `timeFilter` relativ (`-30 day`..`0 day`) und exakt (`2026-01-01`..`2026-01-31`) | Relativ Total=`5`; Exakt Total=`4`, `loesung_avg=30`, `schliessquote=75`. |
| `v2.expr.tuple_and_all` | `tuple(eingang, Prioritaet="Kritisch") / eingang * 100` je Queue | `VPS=33.3`, `Web=50`, `Billing=0`, `Account=100`, Total=`37.5`. |
| `v2.expr.if_and_div0` | `if(loesung_avg <= 20, 1, 0)` + Schutz vor Division durch 0 | `VPS=1`, `Web=0`, `Billing=0`, `Account=1`, Total=`1`; `if(0 > 0, 1/0, 99) = 99`. |
| `v2.expr.prev_and_cumulative` | `prevPeriod(eingang)` und `cumulative(eingang) - cumulative(geschlossen)` über Monate | `prevPeriod`: `[null, 1, 4]`; Backlog: `Dez 2025=0`, `Jan 2026=1`, `Feb 2026=2`. |
| `v2.calc.stat_and_trend` | Add calculated auf `Queue` (`eingang = [3, 2, 2, 1]`) | `statAvg=2`, `statMedian=2`, `statMin=1`, `statMax=3`, `linearTrend=[2.9, 2.3, 1.7, 1.1]`. |
| `v2.top.all_others` | Top 2 Queues (`VPS`, `Web`) + `others: true` | `VPS=[3, 2, 66.7, 15]`, `Web=[2, 1, 50, 30]`, `All others=[3, 3, 100, 20]`, Total=`[8, 6, 75, 20]`. |
| `v2.hide_empty_vs_nonempty` | `nonzero(eingang - geschlossen)` unter Nonempty vs. Hide Empty | Nonempty zeigt 4 Queues (`1, 1, null, null`); `hideEmpty.rows=true` zeigt nur `VPS (1)` und `Web (1)`. |
| `v2.pages.cascading_nonempty` | `pages: ["Team", "Queue"]`, `nonEmpty.pages: true`, `Team=basic` | Verfügbare `Queue`-Optionen = `["Billing", "Account"]` (ohne `VPS`, `Web`). |
| `v2.agg.distinct_count` | `distinctCount` auf `assignee` je `team` (ignoriert `(none)`) | `tech=2`, `basic=2`, Total=`4`. |
| `v2.format.first_match_wins` | Zwei überlappende Range-Regeln + Heatmap | Erste zutreffende Regel gewinnt; Heatmap liefert normalisierte Intensität `[0..1]` ohne Hex-Werte. |
| `v2.upgrade.v1_parity` | Alle repräsentativen v1-Queries + Legacy-MDX auf `sampleRows()` durch `upgradeQuery` | Zeilen, Spalten, Werte und Totals identisch zum bisherigen Ergebnis; `querySpec` für v1 Byte für Byte unverändert. |
| `v2.security.limits_and_sandbox` | Überschreitung jedes `CUBE_LIMITS.v2`-Werts, ReDoS-Pattern, unbekannte Dim in `tuple()`, Zyklus, `cubeScope` | Alle sauber mit deutscher Meldung abgewiesen (kein Throw im Guard, keine fremden Team-Zeilen). |

---

## 7. Risiken & offene Fragen an den Auftraggeber

### Risiken & Gegenmaßnahmen

| Risiko | Auswirkung | Gegenmaßnahme |
|---|---|---|
| **Regression gespeicherter Reports / bestehender Check-Skripte** | Gespeicherte Dashboards oder `builder:check` / `table:check` / `olap:check` brechen | Strikte Trennung `cubeQueryV1Schema` vs. `v: 2`; `compat: "v1"` im Upgrade-Pfad; alle 7 Bestands-Checks laufen unverändert als Pflicht-Gate nach jeder Änderung. |
| **Kombinatorische Explosion bei Multi-Dim-Achsen + Tupel-Formeln** | Hohe Latenz oder Speicherlast auf dem Server | Harte Grenzen (`maxAxisTuples`, `maxCells = 40.000`, `maxTupleLookups = 50.000`, `maxAstDepth = 16`) + spaltenbasierter `CubeIndex` mit LRU-Obergrenze 32. |
| **Verwirrung zwischen Legacy-`Zeit` (`KW 46`) und neuer `Weekly`-Hierarchie (`2026-W46`)** | Doppelte Wochen-Begriffe im UI | Neue Reports nutzen ausschließlich `Time` mit `Default` und `Weekly`; `legacy_week` existiert nur unsichtbar für den Upgrade-Pfad alter v1-Reports. |
| **Kartenhöhe in der schmalen linken Spalte (`Rows`/`Page filters`, ~300 px)** | Aufgeklapptes Kärtchen schiebt `Rows` nach unten | Maximal ein Kärtchen gleichzeitig aufgeklappt; kompakte Chip-Dichte und max-height mit innerem Scroll für lange Bookmark-/Suchlisten; `rb-side` bleibt sticky. |
| **Tastatur-/Touch-Bedienbarkeit ohne Drag & Drop** | Nutzer ohne Maus oder mit motorischer Einschränkung können Dimensionen nicht platzieren | Gleichberechtigtes 3-Zonen-Klick-/Tastatur-Menü auf freien Kärtchen + `⋮`-Verschiebemenü auf platzierten Kärtchen (inkl. `Measures`), volle WCAG-2.5.7-Konformität. |

### Offene Fragen an den Auftraggeber (max. 5, jeweils mit Empfehlung)

1. **Referenzdatum („Today“) für relative Zeit-Mitglieder bei den eingebauten Beispieldaten (`sample`)**
   - *Frage*: Die Beispieldaten enden am `2026-11-22` (`SAMPLE_TODAY`). Sollen relative Chips (`Last 30 days`, `Current month`, `Current week`) bei der Beispielquelle am echten Tagesdatum oder am Stichtag der Beispieldaten (`2026-11-22`) verankert sein?
   - *Empfehlung*: Für Live-/CSV-/API-Quellen immer das echte Tagesdatum (`Europe/Berlin`); für die Beispielquelle `SAMPLE_TODAY` (`2026-11-22`) als Anker, damit Demo-Reports und Checks nicht nach wenigen Wochen leerlaufen.

2. **Klickverhalten auf einem freien Kärtchen in der `Dimensions`-Zeile (WCAG-2.5.7-Alternative ohne `→ Rows`)**
   - *Frage*: Soll ein Klick (bzw. `Enter`/`Space`) direkt auf einem freien Kärtchen in `Dimensions` ein kompaktes, gleichberechtigtes 3-Zonen-Menü (`Page filters` / `Rows` / `Columns`) öffnen, oder soll nur ein dezentes `⋮`-Icon am Kärtchen dieses Menü öffnen?
   - *Empfehlung*: Klick/`Enter` direkt auf dem freien Kärtchen öffnet das gleichberechtigte 3-Zonen-Menü; Ziehen ab 6 px bleibt sofortiges Drag & Drop. Das hält freie Kärtchen optisch so schlank wie in eazyBI und erspart doppelte Tab-Stopps.

3. **Tabellenkopf-Name bei gemischten Ebenen (aufgeklappte Hierarchie) in v2** *(Projekt-Regel vs. `SKILL.md`)*
   - *Frage*: Bisher benennt `cubeField` (`CLAUDE.md`) eine Spalte immer nach ihrer Ebene (`Monat`, `Firstname`). Wenn durch `+`/`-` in derselben Spalte mehrere Ebenen stehen (`All Time`, `2026`, `Q4 2026`, `Nov 2026`), soll dort der Dimensionsname (`Time`, `Person`) stehen oder die Kopfzelle (wie im eazyBI-Standard) leer bleiben?
   - *Empfehlung*: Bei Einzelebenen-Auswahl (und allen v1-Bestandsreports) bleibt der Ebenen-Name (`Monat`, `Firstname`); bei gemischten Ebenen in einer Spalte steht der **Dimensionsname** (`Time`, `Person`), weil er die Spalte ohne Klick erklärt und zum Tabellenstil des Cockpits passt.

4. **Summenzeile nach Top/Bottom N bei aktiviertem „All others“** *(eigene Konkretisierung ggü. `SKILL.md`)*
   - *Frage*: Soll die `Total`-Zeile bei aktivem `Top N` + `All others` den echten Gesamtwert über alle Daten (Top N + All others) zeigen?
   - *Empfehlung*: Ja – mit `All others` rechnet `Total` über alle Zeilen (sodass `% of total` über Top N + All others exakt 100 % ergibt); ohne `All others` rechnet `Total` weiterhin nur über die sichtbaren Top-N-Zeilen.

5. **Platzierung von `Wochentag` in der Zeitdimension**
   - *Frage*: Soll `Wochentag` (Mo–So) als eigene flache Unter-Ebene im `Time`-Kärtchen neben `Default` und `Weekly` erscheinen oder als eigene Dimension in der `Dimensions`-Zeile?
   - *Empfehlung*: Als eigener flacher Unterblock `Weekday` im `Time`-Kärtchen (außerhalb der Drill-Ketten von `Default` und `Weekly`). So bleibt die `Dimensions`-Zeile aufgeräumt und bestehende `Wochentag`-Reports bleiben thematisch bei `Time`.
