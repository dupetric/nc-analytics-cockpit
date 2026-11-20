/**
 * Visual-Builder Persistenz-/Publish-Check: `npm run builder:check`
 *
 * WG3-Regressionscheck für den visuellen Report-Editor (Superset/eazyBI-like,
 * auf der Cube-Engine). Verifiziert deterministisch den WG1-Handoff
 * (`src/lib/report/editor/builder/{config,mdx}.ts`) gegen die bestehenden,
 * unveränderten Lese-/Publish-Pfade:
 *
 *   A. Roundtrip-Identität: config → visualConfigToMdx → visualConfigFromMdx
 *      → config (3 Cubes × 3 Charttypen × Zeilendimension 0/1, plus eine
 *      Konfiguration mit Titel+Beschreibung und eine Multi-Measure-Konfiguration
 *      inkl. berechnetem Measure). Das Artefakt ist EXAKT EIN <QueryCube>-Tag.
 *   B. Cube-Engine + Publish-Guard akzeptieren das Artefakt:
 *      validateCubeQuery(buildQuery(c)) === null und
 *      queryCubeErrors(visualConfigToMdx(c)) === null – genau das, was die
 *      bestehende PUT-Strecke beim Veröffentlichen prüft. Zusätzlich wird der
 *      Datenpfad des QueryCube-Widgets offline ausgeführt (runCubeQuery gegen
 *      den Mock-Snapshot), analog zum Render-Pfad von /preview und /reports.
 *   C. Ablehnungs-Verhalten in beiden Schichten (Guard vs. Read-back):
 *      - Multi-Block-/Fremd-Tag-MDX ist KEIN visueller Report
 *        (visualConfigFromMdx === null). Der Publish-Guard akzeptiert eine
 *        valide Multi-Block-MDX dennoch (das ist normales MDX, nur eben kein
 *        visueller Builder-Report) und lehnt ausschließlich defekte/widrige
 *        QueryCube-Queries ab (deutsch, non-null) – beides wird hier anhand
 *        des tatsächlichen Verhaltens auf dem Branch geprüft.
 *   D. Persistiertes Speicherformat: editorReportDefSchema akzeptiert den
 *      Definition-Body { title, description, mdx: visualConfigToMdx(c),
 *      status, team, … } und lehnt kaputte Bodies ab; eine Konfiguration mit
 *      0 Measures wird von visualConfigError (deutsch) abgewiesen und von
 *      visualConfigToMdx geworfen – die defekte MDX wird also nie persistiert.
 *   E. Render-Allowlist offline: das erzeugte Artefakt trägt nur den einen
 *      QueryCube-Tag, QueryCube ist in mdReportComponents registriert und der
 *      Allowlist-Scan (derselbe wie unknownJsxNames in validate.ts) findet
 *      keine unbekannten Tags. Die reale compileMDX-Strecke von
 *      /preview/[slug] und /reports/[slug] ist server-only und bleibt dem
 *      WG4-Live-Walkthrough vorbehalten (hier gekennzeichnet).
 *
 * Exit-Code-Disziplin wie cube-check.ts / guard-check.ts (beide read-only):
 * Fehler werden gesammelt, jede Zeile beginnt mit „ok –“ oder „FEHLER –“, bei
 * ≥1 FEHLER ist process.exitCode = 1, sonst endet das Skript mit
 * „ALLE BUILDER-CHECKS OK“.
 */

import { isDeepStrictEqual } from "node:util";
import { CUBES, getCube } from "../src/lib/cube/cubes";
import { MdxQueryError } from "../src/lib/cube/mdx";
import { queryCubeErrors } from "../src/lib/cube/guard";
import { runCubeQuery, validateCubeQuery } from "../src/lib/cube/run";
import { buildQuery, visualConfigFromMdx, visualConfigToMdx } from "../src/lib/report/editor/builder/mdx";
import {
  CHART_TYPES,
  visualChartConfigSchema,
  visualConfigError,
} from "../src/lib/report/editor/builder/config";
import type { ChartType, VisualChartConfig } from "../src/lib/report/editor/builder/config";
import { editorReportDefSchema } from "../src/lib/report/editor/store";
import { mockSnapshot } from "../src/lib/report/mock-data";
import { mdReportComponents } from "../src/lib/report/mdx/allowlist";

let failures = 0;

/** Sammele Fehler: „ok –“ auf Erfolg, sonst „FEHLER –“ und exitCode=1 am Ende. */
function check(cond: boolean, okText: string, failText: string, detail?: string): void {
  if (cond) {
    console.log(`  ok – ${okText}`);
  } else {
    failures += 1;
    console.error(`  FEHLER – ${failText}${detail ? `\n    Details: ${detail}` : ""}`);
  }
}

function label(c: VisualChartConfig): string {
  return `[${c.cubeId}]/${c.chartType}/rowDim=${c.rowDim.length}${c.title ? ` (Titel: „${c.title}“)` : ""}`;
}

function configFor(cubeId: string, chartType: ChartType, rowDim: string[], overrides?: Partial<VisualChartConfig>): VisualChartConfig {
  const cube = getCube(cubeId);
  if (!cube) throw new Error(`Unbekannter Cube: ${cubeId}`);
  const base: VisualChartConfig = { cubeId, measures: [cube.measures[0].key], rowDim, chartType };
  return { ...base, ...overrides };
}

function main(): void {
  const SNAP = mockSnapshot("technical");
  const known = CUBES.map((c) => c.id).join(", ");
  console.log(`Builder-Check gegen Team „${SNAP.team}“ (${SNAP.source})\nCubes: ${known}\n`);

  // ── Testmatrix: 3 Cubes × 3 Charttypen × Zeilendimension 0/1,
  //    + Titel/Beschreibung, + Multi-Measure (inkl. berechnetem Measure).
  const combos: VisualChartConfig[] = [];
  for (const cube of CUBES) {
    const dim = cube.dimensions[0].key;
    for (const chartType of CHART_TYPES) {
      combos.push(configFor(cube.id, chartType, []));
      combos.push(configFor(cube.id, chartType, [dim]));
    }
  }
  combos.push({
    cubeId: "tickets",
    measures: ["offene"],
    rowDim: ["Queue"],
    chartType: "line",
    title: "Offene Tickets",
    description: "Nach Queue, mit Beschreibung – der Roundtrip muss verlustfrei sein.",
  });
  combos.push(configFor("eingang", "bar", ["Zeit"], { measures: ["eingang", "geschlossen", "saldo", "schliessquote"] }));

  // ── Block A – Roundtrip-Identität config → MDX → config ───────────────────
  console.log(`A. Roundtrip-Identität (${combos.length} Konfigurationen)`);
  for (const c of combos) {
    const mdx = visualConfigToMdx(c);
    const back = visualConfigFromMdx(mdx);
    check(
      back !== null && isDeepStrictEqual(back, c),
      `Roundtrip ${label(c)}`,
      `Roundtrip verlustbehaftet für ${label(c)}`,
      JSON.stringify({ mdx, back }),
    );
    const tagCount = (mdx.match(/<QueryCube\b/g) ?? []).length;
    check(tagCount === 1, `genau ein QueryCube-Tag ${label(c)}`, `Artefakt enthält ${tagCount} QueryCube-Tags ${label(c)}`, mdx);
    check(
      visualChartConfigSchema.safeParse(c).success,
      `Config-Zod-Schema akzeptiert ${label(c)}`,
      `Config besteht visualChartConfigSchema nicht: ${label(c)}`,
    );
  }

  // ── Block B – Cube-Engine + Publish-Guard akzeptieren das Artefakt ─────────
  console.log("\nB. Cube-Engine + Publish-Guard-Akzeptanz");
  for (const c of combos) {
    const query = buildQuery(c);
    const mdx = visualConfigToMdx(c);
    const engineErr = validateCubeQuery(c.cubeId, query);
    check(engineErr === null, `validateCubeQuery ok ${label(c)}`, `validateCubeQuery lehnt ab ${label(c)}`, engineErr ?? undefined);

    const guardErr = queryCubeErrors(mdx);
    check(guardErr === null, `queryCubeErrors ok ${label(c)}`, `Publish-Guard lehnt das Builder-Artefakt ab ${label(c)}`, guardErr ?? undefined);

    // Datenpfad des QueryCube-Widgets (report data provider → runCubeQuery mit Snapshot).
    const run = runCubeQuery(c.cubeId, query, SNAP);
    check(run.ok, `Datenpfad ok ${label(c)} (runCubeQuery + Snapshot)`, `runCubeQuery schlägt fehl ${label(c)}`, run.ok ? undefined : run.error);
  }

  // ── Block C – Ablehnung in Guard- und Read-back-Schicht ────────────────────
  console.log("\nC. Ablehnungs-Verhalten (Read-back + Publish-Guard, beide Ebenen)");
  const single = (cubeId: string) => visualConfigToMdx(configFor(cubeId, "table", []));

  // Multi-Block (2 gültige QueryCubes): valides MDX, aber KEIN visueller Builder-Report.
  const multiValid = `${single("tickets")}\n${single("eingang")}`;
  check(
    visualConfigFromMdx(multiValid) === null,
    "Read-back lehnt Multi-Block (2 gültige QueryCube) als visuellen Report ab (visualConfigFromMdx = null)",
    "visualConfigFromMdx akzeptiert Multi-Block-MDX als visuellen Report!",
  );
  check(
    queryCubeErrors(multiValid) === null,
    "Publish-Guard akzeptiert valide Multi-Block-MDX weiterhin (gewollt: normales MDX, nur kein Builder-Report)",
    "Publish-Guard lehnt valide Multi-Block-MDX ab – Regression im Guard!",
  );

  // Multi-Block mit defektem zweitem Block: der Guard muss die defekte Query ablehnen (deutsch).
  const multiBroken = `${single("tickets")}\n<QueryCube cube="tickets" query="Kaesesalat" />`;
  check(
    visualConfigFromMdx(multiBroken) === null,
    "Read-back lehnt Multi-Block mit defektem QueryCube ab",
    "visualConfigFromMdx akzeptiert defekten Multi-Block!",
  );
  const brokenErr = queryCubeErrors(multiBroken);
  check(brokenErr !== null, `Publish-Guard lehnt defekte Query ab (deutsch): ${brokenErr}`, "Publish-Guard lehnt defekte Query NICHT ab", brokenErr ?? undefined);

  // Fremd-Tag neben QueryCube: kein visueller Report; der Guard prüft nur QueryCube-Blöcke
  // (Fremd-Tag-Regelung liegt in der Allowlist-Schicht renderReportError/unknownJsxNames, Block E).
  const foreignTag = `<GarstigeKomponente z="1" />\n${single("tickets")}`;
  check(
    visualConfigFromMdx(foreignTag) === null,
    "Read-back lehnt Fremd-Tag neben QueryCube als visuellen Report ab",
    "visualConfigFromMdx akzeptiert Fremd-Tag-MDX!",
  );
  check(
    queryCubeErrors(foreignTag) === null,
    "Publish-Guard bleibt auf QueryCube-Blöcke fokussiert (Fremd-Tags gehören zur Allowlist-Schicht)",
    "Publish-Guard verhält sich unerwartet bei Fremd-Tag",
  );

  // MDX ganz ohne QueryCube: kein visueller Report.
  const statOnly = `<Stat value={42} label="X" />`;
  check(visualConfigFromMdx(statOnly) === null, "Read-back lehnt MDX ohne QueryCube ab (kein visueller Report)", "visualConfigFromMdx akzeptiert Nicht-QueryCube-MDX!");

  // Unbekannter chart-Wert: der Builder erzeugt ihn nie; manuell eingefügt ist er
  // kein rebuildbarer visueller Report, bleibt aber im MDX-Modus publizierbar.
  const badChart = `<QueryCube cube="tickets" query="SELECT {Measures.offene} ON COLUMNS FROM [tickets]" chart="pie" />`;
  check(visualConfigFromMdx(badChart) === null, "Read-back lehnt unbekannten chart-Wert (chart=\"pie\") ab", "visualConfigFromMdx akzeptiert chart=\"pie\"");
  check(queryCubeErrors(badChart) === null, "Publish-Guard bleibt chart-agnostisch (nur cube+query geprüft)", "Publish-Guard ändert sein Verhalten durch chart");

  // ── Block D – Persistiertes Speicherformat + Config-Gültigkeit ──────────────
  console.log("\nD. Persistiertes Speicherformat (editorReportDefSchema) + Gültigkeit");
  const defBody = {
    slug: "wg3-builder-check",
    title: "WG3 Builder-Check",
    description: "Persistence-Pfad-Probe",
    team: "technical" as const,
    ownerSub: "sub-builder-check",
    ownerName: "Builder-Check",
    status: "draft" as const,
    updatedBySub: "sub-builder-check",
    createdAt: "2026-11-20T00:00:00.000Z",
    updatedAt: "2026-11-20T00:00:00.000Z",
    revisions: [],
    mdx: visualConfigToMdx(combos[0]),
  };
  {
    const parsed = editorReportDefSchema.safeParse(defBody);
    check(
      parsed.success,
      "editorReportDefSchema akzeptiert den gespeicherten Body (mdx = visualConfigToMdx(c))",
      "editorReportDefSchema lehnt den gespeicherten Body ab",
      parsed.success ? undefined : JSON.stringify(parsed.error.issues),
    );
  }
  {
    const withMeta = { ...defBody, mdx: visualConfigToMdx(combos[combos.length - 2]) };
    const parsed = editorReportDefSchema.safeParse(withMeta);
    check(
      parsed.success,
      "editorReportDefSchema akzeptiert Body mit Titel-/Beschreibung-MDX",
      "editorReportDefSchema lehnt Body mit Titel-/Beschreibung-MDX ab",
      parsed.success ? undefined : JSON.stringify(parsed.error.issues),
    );
  }
  check(
    !editorReportDefSchema.safeParse({ ...defBody, title: "" }).success,
    "editorReportDefSchema lehnt Body mit leerem Titel ab",
    "editorReportDefSchema akzeptiert leeren Titel",
  );
  check(
    !editorReportDefSchema.safeParse({ ...defBody, status: "weird" }).success,
    "editorReportDefSchema lehnt unbekannten Status ab",
    "editorReportDefSchema akzeptiert unbekannten Status",
  );

  // 0 Measures: visualConfigError (deutsch) weist ab, visualConfigToMdx wirft –
  // die defekte MDX wird vom v1-Builder nie erzeugt und damit nie persistiert.
  const zeroMeasures: VisualChartConfig = { cubeId: "tickets", measures: [], rowDim: [], chartType: "table" };
  const zeroErr = visualConfigError(zeroMeasures);
  check(zeroErr !== null, `visualConfigError lehnt 0 Measures ab (deutsch): ${zeroErr}`, "visualConfigError akzeptiert 0 Measures", zeroErr ?? undefined);
  let zeroThrows = false;
  try {
    visualConfigToMdx(zeroMeasures);
  } catch (e) {
    zeroThrows = e instanceof MdxQueryError;
  }
  check(zeroThrows, "visualConfigToMdx WIRFT bei 0 Measures (MdxQueryError)", "visualConfigToMdx erzeugt statt zu werfen bei 0 Measures");

  // Mehr als eine Zeilendimension ist v1-out-of-scope: visualConfigError + buildQuery weisen ab.
  const twoDims: VisualChartConfig = { cubeId: "tickets", measures: ["offene"], rowDim: ["Queue", "Alter"], chartType: "table" };
  const twoDimsErr = visualConfigError(twoDims);
  check(twoDimsErr !== null, `visualConfigError lehnt 2 Zeilendimensionen ab (deutsch): ${twoDimsErr}`, "visualConfigError akzeptiert 2 Zeilendimensionen", twoDimsErr ?? undefined);
  let twoDimsThrows = false;
  try {
    visualConfigToMdx(twoDims);
  } catch (e) {
    twoDimsThrows = e instanceof MdxQueryError;
  }
  check(twoDimsThrows, "buildQuery WIRFT bei 2 Zeilendimensionen (MdxQueryError)", "buildQuery erzeugt statt zu werfen bei 2 Zeilendimensionen");

  // ── Block E – Render-Allowlist offline (/preview- und /reports-Renderpfad) ──
  console.log("\nE. Render-Allowlist (offline) – QueryCube-Tag wird von der Allowlist akzeptiert");
  // WIDGET_NAMES exakt wie in validate.ts (unknownJsxNames): Großbuchstaben-Allowlist-Keys.
  const widgetNames = new Set<string>(Object.keys(mdReportComponents).filter((k) => /^[A-Z]/.test(k)));
  check(widgetNames.has("QueryCube"), "QueryCube ist in mdReportComponents (Render-Allowlist) registriert", "QueryCube fehlt in mdReportComponents!");
  for (const c of combos) {
    const mdx = visualConfigToMdx(c);
    const cleaned = mdx.replace(/```[\s\S]*?```/g, " ").replace(/`[^`]*`/g, " ");
    const names = new Set<string>();
    const re = /<([A-Z][A-Za-z0-9$_]*)\b/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(cleaned)) !== null) names.add(m[1]);
    const unknown = [...names].filter((n) => !widgetNames.has(n)).sort();
    check(unknown.length === 0, `Allowlist-Scan ok ${label(c)} (keine unbekannten Tags)`, `Unbekannte Tags im Builder-Artefakt ${label(c)}: ${unknown.join(", ")}`, mdx);
  }
  {
    const foreign = `<GarstigeKomponente z="1" />`;
    const cleaned = foreign.replace(/```[\s\S]*?```/g, " ").replace(/`[^`]*`/g, " ");
    const names = new Set<string>();
    const re = /<([A-Z][A-Za-z0-9$_]*)\b/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(cleaned)) !== null) names.add(m[1]);
    const unknown = [...names].filter((n) => !widgetNames.has(n)).sort();
    check(unknown.length > 0, `Allowlist lehnt unbekanntes Fremd-Tag ab („${unknown.join(", ")}“)`, "Allowlist-Scan erkennt Fremd-Tag nicht");
  }

  // Hinweis für WG4: compileMDX selbst (server-only, next-mdx-remote/rsc) wird
  // offline nicht ausgeführt – der Live-Walkthrough von /preview und /reports
  // ist der WG4-Acceptance-Schritt.
  console.log("\nHinweis WG4-Live: renderReportError/compileMDX (server-only) wird offline übersprungen –");
  console.log("  /preview/[slug] und /reports/[slug] sind im WG4-Live-Walkthrough zu verifizieren.");

  console.log(failures === 0 ? "\nALLE BUILDER-CHECKS OK" : `\n${failures} FEHLER`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main();
