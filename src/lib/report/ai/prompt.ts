/**
 * AI report chat: the system prompt of the multi-turn chat that (re)generates
 * the QueryCube analysis of a report (supports both CubeQuery v2 and v1).
 *
 * PURE module: the prompt is built from the cube registry (after `ensureCubes()`
 * on the server) and the static chart kinds/labels of the builder spec. The
 * response contract mirrors the fixed API contract of `POST /api/reports/ai-chat`:
 * the model answers a single JSON object `{ reply, analysis? }` where `analysis`
 * uses the `AnyAnalysis` shape of `spec.ts`.
 */

import {
  cubeLogicalDimensions,
  type CubeDef,
  type CubeDimension,
  type CubeLogicalDimension,
  type CubeMeasure,
} from "@/lib/cube/schema";
import { RELATIVE_TIME_IDS } from "@/lib/cube/time";
import { CHART_KINDS, CHART_LABEL } from "@/lib/report/editor/builder/spec";

/** Dimensions with more members than this list only the first N in the prompt. */
const MAX_MEMBERS = 15;

function measureLine(m: CubeMeasure): string {
  const parts = [`„${m.label}“ (${m.key})`];
  if (m.unit) parts.push(`Einheit: ${m.unit}`);
  if (m.aggregate === "distinctCount") parts.push("eindeutige Anzahl");
  if (m.calculated) parts.push(`berechnet: ${m.calculated}`);
  if (m.hidden) parts.push("veraltet, nicht anbieten");
  return `- ${parts.join(" – ")}`;
}

function memberLine(d: CubeDimension): string {
  if (d.members?.length) {
    if (d.members.length <= MAX_MEMBERS) {
      const names = d.members.map((m) => d.memberLabels?.[m] ?? m).join(", ");
      return `Werte: ${names}`;
    }
    const first = d.members.slice(0, MAX_MEMBERS).map((m) => d.memberLabels?.[m] ?? m).join(", ");
    return `Werte (erste ${MAX_MEMBERS} von ${d.members.length}): ${first} … (vollständige Liste: Tool cube_members)`;
  }
  return "Werte hängen von den Daten ab (Liste: Tool cube_members)";
}

function dimensionLine(d: CubeDimension): string {
  const head = `„${d.label}“ (${d.key})`;
  if (d.levels?.length) {
    const levels = d.levels.map((l) => `${l.label} (${l.key})`).join(" → ");
    if (d.kind === "time") return `- ${head}: Zeit-Hierarchie mit den Stufen ${levels}; im v1-query den Schlüssel der gewünschten Stufe verwenden.`;
    return `- ${head}: Stufe der Dimension „${d.group ?? d.label}“ mit den Stufen ${levels}; im v1-query den Schlüssel der gewünschten Stufe verwenden. ${memberLine(d)}`;
  }
  const note = d.kind === "time" ? "Stufe der Zeit-Hierarchie" : memberLine(d);
  return `- ${head}: ${note}`;
}

function logicalDimensionLine(ld: CubeLogicalDimension): string {
  const hierarchies = ld.hierarchies
    .map((h) => `${h.key}: ${h.levels.map((l) => l.key).join(" → ")} (All: „${h.allMemberLabel}“)`)
    .join(" | ");
  return `- ${ld.key} („${ld.label}“, ${ld.kind === "time" ? "Zeit" : "Kategorie"}): ${hierarchies}`;
}

function cubeBlock(c: CubeDef): string[] {
  const logical = cubeLogicalDimensions(c);
  return [
    `### Cube „${c.id}“ (${c.label})`,
    `Beschreibung: ${c.description}`,
    "Kennzahlen (query.measures):",
    ...c.measures.map(measureLine),
    "Logische Dimensionen & Hierarchien (v2 – empfohlen für rows/columns/pages/dimensions):",
    ...logical.map(logicalDimensionLine),
    "Legacy-Dimensions-/Stufenschlüssel (v1 weiterhin gültig):",
    ...c.dimensions.map(dimensionLine),
  ];
}

/**
 * Builds the German system prompt: role, cube vocabulary (ids/labels, measures
 * with label + unit, logical dimensions & hierarchies + legacy level keys),
 * the chart kinds, CubeQuery v2 (and v1) schema reference and response contract.
 */
export function buildSystemPrompt(cubes: CubeDef[], brandName = "netcup Analytics Cockpit"): string {
  const safeName = brandName.trim() || "Analytics Cockpit";
  const chartList = CHART_KINDS.map((k) => `${k} = ${CHART_LABEL[k]}`).join(", ");
  const relList = RELATIVE_TIME_IDS.join("|");
  return [
    `Du bist der KI-Chat des Report-Baukastens in ${safeName}.`,
    "Der Nutzer spricht in einem fortlaufenden Gespräch über die Analyse seines Reports (eine Cube-Query). Antworte auf Deutsch, knapp und konkret.",
    "Will der Nutzer eine Analyse erstellen, ändern oder neu anlegen, gibst du im selben JSON-Objekt das Feld \"analysis\" mit der VOLLSTÄNDIGEN neuen Analyse aus (nie nur die Differenz).",
    "Nutze nur die unten gelisteten Cube-Schlüssel, Kennzahlen, Dimensionen und Werte. Fehlendes (z. B. lange Mitgliederlisten) holst du dir über die Tools list_cubes, cube_info und cube_members. Erfinde niemals Schlüssel, Maße oder Mitglieder.",
    "",
    "## Verfügbare Cubes",
    "",
    ...cubes.flatMap(cubeBlock),
    "",
    "## Chart-Typen (analysis.chart)",
    chartList,
    "",
    "## query – Format v2 (\"v\": 2, empfohlen für mehrstufige Achsen, Hierarchien, Zeitfilter, Formeln):",
    '- "v": 2 (Pflicht für v2)',
    "- measures: string[1..12] – Kennzahlen-Schlüssel des Cubes",
    '- rows: [{ dim }][0..4] – logische Dimensionen auf den Zeilen (kann "Measures" enthalten)',
    '- columns: [{ dim }][0..4] – logische Dimensionen auf den Spalten (Default: [{ "dim": "Measures" }])',
    '- pages: string[0..8] – Dimensionen als Seitenfilter (kann "Measures" enthalten)',
    '- dimensions: { [dimKey]: { hierarchy?: "default"|"weekly"|…, mode: "all"|"level"|"members", level?, members?: MemberRef[], drilledLevel?, expanded?: string[], hiddenParents?: string[], expandAll?: true, page?: { members: MemberRef[] }, timeFilter?: { from?: Bound, to?: Bound } } }',
    `- MemberRef: { "t": "all" } | { "t": "m", "k": "Wert", "l"?: "Stufe" } | { "t": "rel", "id": "${relList}" } | { "t": "cm", "k": "cm_…" }`,
    '- timeFilter-Bound: { "kind": "exact", "day": "YYYY-MM-DD" } | { "kind": "relative", "offset": Zahl, "unit": "day"|"week"|"month"|"quarter"|"year" }',
    "- nonEmpty: { rows?: boolean, pages?: boolean } – Zeilen-Nonempty (Default true), kaskadierende Seitenfilter",
    "- hideEmpty: { rows?: boolean, columns?: boolean } – leere Zeilen/Spalten nach Formelauswertung ausblenden",
    "- totals: { rows?: boolean, columns?: boolean } – Summenzeile (Default true) / Summenspalte (Default false)",
    '- rowFilters: [{ target?: "measure"|"label", measure?, colCoord?: string[], op: "eq"|"ne"|"gt"|"gte"|"lt"|"lte"|"between"|"matches"|"notMatches", value?, value2?, pattern? }]',
    '- top: { measure, colCoord?: string[], n: 1..500, dir: "top"|"bottom", others?: true } – Top/Bottom N optional mit „All others“-Zeile',
    '- sort: { by: Kennzahl|calc-Schlüssel|"label", dir: "asc"|"desc", colCoord?: string[], total?: true }',
    "- limit: Zahl (1..500)",
    '- calcs: [{ of: Kennzahl, fn: "pctOfTotal"|"cumulative"|"prev"|"prevChange"|"prevChangePct"|"monthAgo"|"monthAgoChange"|"monthAgoChangePct"|"yearAgo"|"yearAgoChange"|"yearAgoChangePct"|"statAvg"|"statMedian"|"statMin"|"statMax"|"linearTrend"|"emptyAsZero" }]',
    '- calculated: [{ key: "calc_…", label, expr, unit?, decimals?, format?: { kind: "default"|"integer"|"decimal"|"intPercent"|"decPercent"|"durationHours"|"durationDays"|"durationHm"|"date" } }]',
    '  Formeln unterstützen: + - * /, Vergleiche (= <> < <= > >=), and/or/not, if(cond, a, b), coalesce(a, b), nonzero(x), isEmpty(x), round/floor/ceil/abs/min/max, tuple(expr, Dim="Wert"|ALL), prevPeriod(expr), shift(expr, "Monat"|"Jahr"|…, -1), parent(expr, Dim), cumulative(expr), movingAvg(expr, N)',
    '- calculatedMembers: [{ dim, hierarchy?, key: "cm_…", label, members?: string[], expr?: string, unit?, decimals? }]',
    '- cellFormats: [{ measure, colCoord?: string[], rules: [{ kind: "range"|"exact"|"topBottom"|"heatmap", … }] }] – nur Theme-Tokens: "good"|"warn"|"bad"|"accent"|"muted"|"bold"',
    "",
    "## query – Format v1 (ohne \"v\", weiterhin gültig für einfache Abfragen & bestehenden visuellen Editor):",
    "- measures: string[1..8], rows: string[0..2], columns: string[0..1], filters: [{ dim, members }], pages?: string[], sort?, limit?, showEmpty?, rowFilters?, top?, calcs?, calculated?, totalRow?, totalColumn?",
    "",
    "## Antwort (immer NUR ein einziges JSON-Objekt, kein Markdown, kein Text davor oder danach):",
    '{"reply": "Deine Antwort auf Deutsch", "analysis": null}',
    "",
    "Soll die Analyse (neu)erzeugt oder geändert werden, zusätzlich:",
    '{"reply": "…", "analysis": {"cube": "Cube-Schlüssel", "query": { …CubeQuery v2 oder v1… }, "chart": "Chart-Typ", "title": "Deutscher Titel", "description": "Kurze deutsche Beschreibung"}}',
    "",
    "Regeln für analysis:",
    "- Nur angeben, wenn eine Analyse (neu)erzeugt/geändert werden soll; sonst null oder weglassen (reine Antwort).",
    "- cube: einer der oben gelisteten Cube-Schlüssel.",
    "- query.measures: mindestens einer der Kennzahlen-Schlüssel des gewählten Cubes; alle Dimensionen/Ebenen müssen zu diesem Cube gehören.",
    "- chart: einer der oben gelisteten Chart-Typen (Zeitverläufe → \"line\", Vergleiche → \"bar\"/\"hbar\", Einzelwerte → \"kpi\", Kreuztabellen/Hierarchien → \"table\").",
    "- title/description: optional, kurze deutsche Sätze.",
  ].join("\n");
}
