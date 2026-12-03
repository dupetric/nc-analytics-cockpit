/**
 * AI report chat: the system prompt of the multi-turn chat that (re)generates
 * the QueryCube analysis of a report.
 *
 * PURE module: the prompt is built from the cube registry (after `ensureCubes()`
 * on the server) and the static chart kinds/labels of the builder spec. The
 * response contract mirrors the fixed API contract of `POST /api/reports/ai-chat`:
 * the model answers a single JSON object `{ reply, analysis? }` where `analysis`
 * uses the `Analysis` shape of `spec.ts`.
 */

import type { CubeDef, CubeDimension, CubeMeasure } from "@/lib/cube/schema";
import { CHART_KINDS, CHART_LABEL } from "@/lib/report/editor/builder/spec";

/** Dimensions with more members than this list only the first N in the prompt. */
const MAX_MEMBERS = 15;

function measureLine(m: CubeMeasure): string {
  const parts = [`„${m.label}“ (${m.key})`];
  if (m.unit) parts.push(`Einheit: ${m.unit}`);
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
    if (d.kind === "time") return `- ${head}: Zeit-Hierarchie mit den Stufen ${levels}; im query den Schlüssel der gewünschten Stufe verwenden.`;
    return `- ${head}: Stufe der Dimension „${d.group ?? d.label}“ mit den Stufen ${levels}; im query den Schlüssel der gewünschten Stufe verwenden. ${memberLine(d)}`;
  }
  const note = d.kind === "time" ? "Stufe der Zeit-Hierarchie" : memberLine(d);
  return `- ${head}: ${note}`;
}

function cubeBlock(c: CubeDef): string[] {
  const lines: string[] = [
    `### Cube „${c.id}“ (${c.label})`,
    `Beschreibung: ${c.description}`,
    "Kennzahlen (query.measures):",
    ...c.measures.map(measureLine),
    "Dimensionen (query.rows / query.columns / query.filters / query.pages):",
    ...c.dimensions.map(dimensionLine),
  ];
  return lines;
}

/**
 * Builds the German system prompt: role, cube vocabulary (ids/labels, measures
 * with label + unit, dimensions with label + hierarchy levels + member list),
 * the chart kinds, a `CubeQuery` key reference and the response contract.
 */
export function buildSystemPrompt(cubes: CubeDef[]): string {
  const chartList = CHART_KINDS.map((k) => `${k} = ${CHART_LABEL[k]}`).join(", ");
  return [
    "Du bist der KI-Chat des Report-Baukastens im netcup Analytics Cockpit.",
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
    "## query (CubeQuery) – nur \"measures\" ist Pflicht, alles andere optional (Default = aus):",
    '- measures: string[1..8] – Kennzahlen-Schlüssel des Cubes',
    "- rows: string[0..2] – Dimensionen als Zeilen",
    "- columns: string[0..1] – Dimension als Spalten (Querkaste)",
    '- filters: [{ dim, members: string[] }] – nur Zeilen, deren Dimensionswert in members liegt',
    "- pages: string[] – Dimensionen zusätzlich als Seitenfilter (Dropdowns über dem Ergebnis)",
    '- sort: { by: Kennzahl|calc-Schlüssel|"label", dir: "asc"|"desc", member?: string }',
    "- limit: Zahl (1..500) – nach Sortierung nur die ersten N Zeilen behalten",
    "- showEmpty: true – auch Mitglieder ohne Daten auflisten",
    '- rowFilters: [{ measure, member?, op: "eq"|"ne"|"gt"|"gte"|"lt"|"lte"|"between", value: Zahl, value2?: Zahl }]',
    '- top: { measure, member?, n, dir: "top"|"bottom" } – die n größten/kleinsten Zeilen',
    '- calcs: [{ of: Kennzahl, fn: "pctOfTotal"|"cumulative"|"prev"|"prevChange"|"prevChangePct" }]',
    '- calculated: [{ key: "calc_…" (Kleinbuchstaben/Ziffern/_), label, expr: Formel über Kennzahlen (+ - * / und Klammern), unit?, decimals? }]',
    "- totalRow: false – Summenzeile ausblenden",
    "- totalColumn: true – Summenspalte in der Querkaste",
    "",
    "## Antwort (immer NUR ein einziges JSON-Objekt, kein Markdown, kein Text davor oder danach):",
    '{"reply": "Deine Antwort auf Deutsch", "analysis": null}',
    "",
    "Soll die Analyse (neu)erzeugt oder geändert werden, zusätzlich:",
    '{"reply": "…", "analysis": {"cube": "Cube-Schlüssel", "query": { …CubeQuery… }, "chart": "Chart-Typ", "title": "Deutscher Titel", "description": "Kurze deutsche Beschreibung"}}',
    "",
    "Regeln für analysis:",
    "- Nur angeben, wenn eine Analyse (neu)erzeugt/geändert werden soll; sonst null oder weglassen (reine Antwort).",
    "- cube: einer der oben gelisteten Cube-Schlüssel.",
    "- query.measures: mindestens einer der Kennzahlen-Schlüssel des gewählten Cubes; rows/columns/filters/pages nur Dimensionsschlüssel desselben Cubes.",
    "- chart: einer der oben gelisteten Chart-Typen (Zeitverläufe → \"line\", Vergleiche → \"bar\"/\"hbar\", Einzelwerte → \"kpi\").",
    "- title/description: optional, kurze deutsche Sätze.",
  ].join("\n");
}
