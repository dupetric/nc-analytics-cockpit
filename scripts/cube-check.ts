/**
 * Cube-engine check: `npm run cube:check`
 *
 * Runs representative MDX-subset queries against the mock snapshots for both
 * teams and prints the resulting grids – including an invalid query to show
 * the sandbox rejecting it. Uses the exact same parse + evaluate pipeline as
 * the publish guard / report render.
 */
import { mockSnapshot } from "../src/lib/report/mock-data";
import { CUBES, getCube } from "../src/lib/cube/cubes";
import type { CubeDef } from "../src/lib/cube/schema";
import { extractFacts } from "../src/lib/cube/facts";
import { MdxQueryError, parseMdx } from "../src/lib/cube/mdx";
import { executeMdx, type CubeResult } from "../src/lib/cube/eval";
import { runCubeQuery, validateCubeQuery } from "../src/lib/cube/run";
import { cubeListEntry, cubeMetadata } from "../src/lib/cube/api";

function fmt(v: number | null): string {
  return v === null ? "–" : String(v);
}

function printGrid(label: string, r: CubeResult): void {
  const head = `  ${label}  (${r.cubeLabel})`;
  const colW = Math.max(18, ...r.columns.map((c) => c.length + 2));
  const rows = r.rows;
  const rowW = Math.max(10, ...rows.map((x) => x.label.length + 4));
  console.log(head);
  console.log(`  ${"".padEnd(rowW)}${r.columns.map((c) => c.padStart(colW)).join("")}`);
  for (const row of rows) {
    console.log(
      `  ${row.label.padEnd(rowW)}${row.values.map((v) => fmt(v).padStart(colW)).join("")}`,
    );
  }
  console.log("");
}

async function main(): Promise<void> {
  const snap = mockSnapshot("technical");
  console.log(`Cube-Check gegen Team „${snap.team}“ (${snap.source})\n`);

  const cases: Record<string, string> = {
    tickets: `SELECT NON EMPTY {Measures.offene} ON COLUMNS,
       NON EMPTY {[Alter].Members} ON ROWS
       FROM [tickets]
       WHERE [Queue].[Rootserver]`,
    eingang: `SELECT {Measures.eingang, Measures.geschlossen, Measures.prognose} ON COLUMNS,
       {[Zeit].Members} ON ROWS
       FROM [eingang]`,
    mitarbeiter: `SELECT {Measures.worklogs, Measures.reopen} ON COLUMNS,
       {[Mitglied].Members} ON ROWS
       FROM [mitarbeiter]`,
  };

  for (const [cubeId, query] of Object.entries(cases)) {
    const cube = getCube(cubeId);
    if (!cube) continue;
    const result = executeMdx(cube, extractFacts(cube.id, snap), parseMdx(query));
    printGrid(`SELECT ${cube.dimensions.map((d) => `[${d.key}]`).join(" · ")}`, result);
  }

  // Berechnete Measures werden nach Zeilen-Aggregation ausgewertet (Saldo, Schließquote).
  const calc = executeMdx(
    getCube("eingang")!,
    extractFacts("eingang", snap),
    parseMdx(`SELECT {Measures.eingang, Measures.geschlossen, Measures.saldo, Measures.schliessquote} ON COLUMNS, {[Zeit].Members} ON ROWS FROM [eingang]`),
  );
  printGrid("Berechnete Measures (Eingang/Schließquote)", calc);

  // Sandbox für berechnete Measures: unbekannter Measure-Ref in der Berechnung
  // muss abgewiesen werden, auch wenn die Basis-Measures existieren.
  const badRefCube: CubeDef = { ...getCube("eingang")!, measures: [
    { key: "eingang", label: "Eingang", aggregate: "sum" },
    { key: "geschlossen", label: "Geschlossen", aggregate: "sum" },
    { key: "x", label: "X", calculated: "eingang - kaese" },
  ] };
  try {
    executeMdx(badRefCube, extractFacts("eingang", snap), parseMdx(`SELECT {Measures.x} ON COLUMNS FROM [eingang]`));
    console.error("FEHLER: berechnetes Measure mit unbekanntem Ref wurde NICHT abgewiesen!");
    process.exitCode = 1;
  } catch (e) {
    if (e instanceof MdxQueryError) console.log(`Calc-Sandbox ok – abgewiesen: ${e.message}`);
    else throw e;
  }

  // Zirkuläre Abhängigkeit zwischen berechneten Measures muss abgewiesen werden.
  const cycleCube: CubeDef = { ...getCube("eingang")!, measures: [
    { key: "a", label: "A", calculated: "b + 1" },
    { key: "b", label: "B", calculated: "a * 2" },
  ] };
  try {
    executeMdx(cycleCube, extractFacts("eingang", snap), parseMdx(`SELECT {Measures.a} ON COLUMNS FROM [eingang]`));
    console.error("FEHLER: zirkulärer berechneter Measure wurde NICHT abgewiesen!");
    process.exitCode = 1;
  } catch (e) {
    if (e instanceof MdxQueryError) console.log(`Calc-Sandbox ok – abgewiesen: ${e.message}`);
    else throw e;
  }

  // No ROWS axis → single "Gesamt" row.
  const total = executeMdx(
    getCube("mitarbeiter")!,
    extractFacts("mitarbeiter", snap),
    parseMdx(`SELECT {Measures.worklogs} ON COLUMNS FROM [mitarbeiter]`),
  );
  printGrid("Gesamt (ohne ON ROWS)", total);

  // Team-abhängige Dimension: Queue-Mitglieder stammen aus dem jeweiligen Snapshot.
  const basicSnap = mockSnapshot("basic");
  const basicQueues = executeMdx(
    getCube("tickets")!,
    extractFacts("tickets", basicSnap),
    parseMdx(`SELECT {Measures.offene} ON COLUMNS, {[Queue].Members} ON ROWS FROM [tickets]`),
  );
  printGrid(`Team basic – Queues (dynamische Dimension)`, basicQueues);

  // Sandbox: unknown measure must be rejected.
  const bad = `SELECT {Measures.kaese} ON COLUMNS, {[Alter].Members} ON ROWS FROM [tickets]`;
  try {
    executeMdx(getCube("tickets")!, extractFacts("tickets", snap), parseMdx(bad));
    console.error("FEHLER: ungültige Query wurde NICHT abgewiesen!");
    process.exitCode = 1;
  } catch (e) {
    if (e instanceof MdxQueryError) {
      console.log(`Sandbox ok – abgewiesen: ${e.message}`);
    } else {
      throw e;
    }
  }

  // Geschlossene Grammatik: alles außerhalb des MDX-Subsets muss der Parser
  // abweisen – führender Text vor SELECT, nachlaufender Text, Stray-Tokens
  // zwischen Achse und FROM, WHERE vor FROM, doppelte Achsen.
  const grammarBreaks: Array<[string, string]> = [
    ["führender Text vor SELECT", `garbage SELECT {Measures.offene} ON COLUMNS FROM [tickets]`],
    ["nachlaufender Text nach FROM/WHERE", `SELECT {Measures.offene} ON COLUMNS FROM [tickets] OHNE WHERE`],
    ["Stray-Token zwischen Achse und FROM", `SELECT {Measures.offene} ON COLUMNS ZEBRA FROM [tickets]`],
    ["Stray-Token nach ON ROWS", `SELECT {Measures.offene} ON COLUMNS, {[Alter].Members} ON ROWS DELETE * FROM [tickets]`],
    ["WHERE vor FROM", `SELECT {Measures.offene} ON COLUMNS WHERE [Queue].[x] FROM [tickets]`],
    ["doppelte ON COLUMNS-Achse", `SELECT {Measures.offene} ON COLUMNS, {Measures.geschlossen} ON COLUMNS FROM [eingang]`],
  ];
  for (const [label, q] of grammarBreaks) {
    try {
      parseMdx(q);
      console.error(`FEHLER: Grammatik-Regression (${label}) wurde NICHT abgewiesen: ${q}`);
      process.exitCode = 1;
    } catch (e) {
      if (e instanceof MdxQueryError) console.log(`Closed-Grammar ok – abgewiesen (${label}): ${e.message}`);
      else throw e;
    }
  }

  // Publish-guard helper: valid queries pass, invalid ones get a German error.
  const guardOk =
    validateCubeQuery("tickets", cases.tickets) === null &&
    validateCubeQuery("eingang", cases.eingang) === null &&
    validateCubeQuery("mitarbeiter", cases.mitarbeiter) === null;
  if (!guardOk) {
    console.error("FEHLER: gültige Query wurde vom Publish-Guard abgelehnt!");
    process.exitCode = 1;
  } else {
    console.log("Publish-Guard ok – gültige Queries durchgelassen");
  }
  const guardErr = validateCubeQuery("tickets", bad);
  if (guardErr === null) {
    console.error("FEHLER: ungültige Query wurde vom Publish-Guard NICHT abgelehnt!");
    process.exitCode = 1;
  } else {
    console.log(`Publish-Guard ok – abgewiesen: ${guardErr}`);
  }

  // Multi-cube runner: any number of cubes resolves per cubeId over one snapshot.
  const runs = ["tickets", "eingang", "mitarbeiter"].map((id) => runCubeQuery(id, cases[id], snap));
  if (runs.some((r) => !r.ok)) {
    console.error("FEHLER: multi-cube runCubeQuery fehlgeschlagen!");
    process.exitCode = 1;
  } else {
    console.log(`Multi-Cube runCubeQuery ok – ${runs.length} Cubes aufgelöst: ${runs.map((r) => (r as { result: CubeResult }).result.cubeLabel).join(" · ")}`);
  }

  // Cube-API serializers: every listed cube must serialize to a complete list
  // entry, and the metadata endpoint must expose the calculated measures too.
  const listEntries = CUBES.map(cubeListEntry);
  if (listEntries.some((e) => !e.id || !e.label || e.dimensions.length === 0 || e.measures.length === 0)) {
    console.error("FEHLER: ungültiger Cube-API Listeneintrag!");
    process.exitCode = 1;
  } else {
    console.log(`Cube-API ok – ${listEntries.length} Listeneinträge (Dimension-/Measure-Keys)`);
  }
  const meta = cubeMetadata(getCube("eingang")!);
  const calcInMeta = meta.measures.filter((m) => m.calculated).map((m) => m.key);
  if (calcInMeta.includes("saldo") && calcInMeta.includes("schliessquote") && meta.dimensions.some((d) => d.key === "Zeit")) {
    console.log(`Cube-API ok – Metadaten „[eingang]“ inkl. berechneter Measures (${calcInMeta.join(", ")})`);
  } else {
    console.error("FEHLER: cubeMetadata unvollständig (berechnete Measures fehlen)!");
    process.exitCode = 1;
  }

  // validateOnly path of POST /api/mdx/execute: schema-only check, no snapshot.
  if (validateCubeQuery("eingang", cases.eingang) !== null) {
    console.error("FEHLER: validateOnly lehnt gültige Query ab!");
    process.exitCode = 1;
  } else {
    console.log("Cube-API ok – validateOnly (Schema-Check) akzeptiert gültige Query");
  }

  console.log(`\nCubes in der Registry: ${CUBES.map((c) => `[${c.id}]`).join(", ")}`);
}

main();
