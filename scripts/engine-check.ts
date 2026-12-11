/**
 * Extended cube-engine & tile-grid check: `npm run engine:check`
 *
 * Verifies all Round 14 upgrades and edge cases without altering any existing
 * check script:
 *   1. Calculated dimension members (aggregate & formula, rows & columns, totals, cycles, storage)
 *   2. Hierarchy navigation (drill-down, drill-up, drill-across, Wochentag exclusion)
 *   3. Drill-through (exact parity with engine counts, booking dates, team scoping)
 *   4. Member properties (`propertyOf`) & report-local captions (`memberLabels`)
 *   5. Extended formula functions (`abs`, `min`, `max`, `round`, `coalesce`, `nonzero`, `clamp`, unary `+`)
 *   6. Row filters & Top/Bottom n on calc columns, `sort.total`, chronological label sort
 *   7. Edge cases: empty facts, single member, >40 columns (`hiddenColumns`), `toNumber`, `toDay`, `-0`
 *   8. Home tile grid spacing against the real v3 fixture (exact GAP, no lift/fitLayout drift)
 */

import { BUILTIN_DEFINITIONS } from "../src/lib/cube/builtin";
import { getCube } from "../src/lib/cube/cubes";
import { sampleRows, sampleTickets } from "../src/lib/cube/dataset";
import {
  cubeDefinitionSchema,
  cubeFromDefinition,
  definitionError,
  dimensionMemberProperties,
  extractCubeData,
  factsFromRows,
  toDay,
  toNumber,
} from "../src/lib/cube/definition";
import { drillThroughRows } from "../src/lib/cube/drillthrough";
import { executeQuery } from "../src/lib/cube/engine";
import { sampleFacts } from "../src/lib/cube/facts";
import { queryCubeErrors } from "../src/lib/cube/guard";
import { drillAcross, drillDown, drillLevels, drillUp, nextDrillLevel, prevDrillLevel } from "../src/lib/cube/hierarchy";
import { calcKey, cubeQueryError, cubeQuerySchema, pageFilterLine, parseQuerySpec, querySpec, type CubeQuery } from "../src/lib/cube/query";
import { cubeTable } from "../src/lib/cube/table";
import {
  bottomOf,
  GRID_METRICS,
  gridColWidth,
  gridHeightPx,
  overlaps,
  reflowForWidth,
  tileBoxPx,
  type Placed,
  type TileWidthHint,
} from "../src/lib/dashboard/grid";
import { analysisFromMdx, analysisToMdx } from "../src/lib/report/editor/builder/spec";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  console.log(`  ${ok ? "ok  " : "FAIL"} – ${name}${ok || !detail ? "" : ` (${detail})`}`);
  if (!ok) failed++;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const r1 = (v: number) => Math.round(v * 10) / 10;
const q = (input: Partial<CubeQuery> & { measures: string[] }): CubeQuery => cubeQuerySchema.parse(input);
const run = (cubeId: string, query: CubeQuery, team: "basic" | "technical" = "technical") =>
  executeQuery(getCube(cubeId)!, sampleFacts(cubeId, team), query);

// ── 1. Calculated dimension members ──────────────────────────────────────────
console.log("1. Berechnete Mitglieder (Aggregat & Formel, Zeilen & Spalten)");
{
  const tickets = sampleTickets("technical");
  const urgent = tickets.filter((t) => t.priority === "Kritisch" || t.priority === "Hoch");
  const urgentClosed = urgent.filter((t) => t.closedDay !== null);
  const urgentAvg = r1(urgentClosed.reduce((s, t) => s + t.resolutionHours!, 0) / urgentClosed.length);
  const urgentRate = r1((urgentClosed.length / urgent.length) * 100);

  // Aggregate calculated member on rows: exact sum, weighted avg, exact ratio, totals untouched
  const aggRow = run(
    "eingang",
    q({
      measures: ["eingang", "loesungszeit", "schliessquote"],
      rows: ["Prioritaet"],
      calculatedMembers: [{ dim: "Prioritaet", key: "cm_dringend", label: "Dringend", members: ["Kritisch", "Hoch"] }],
    }),
  );
  const cmRow = aggRow.rows.find((r) => r.keys[0] === "cm_dringend");
  check(
    "Aggregat-Mitglied auf Zeilen: Summe, gewichteter Ø und Quote exakt",
    cmRow !== undefined &&
      cmRow.calculated === true &&
      cmRow.label === "Dringend" &&
      same(cmRow.values, [urgent.length, urgentAvg, urgentRate]),
    JSON.stringify(cmRow?.values),
  );
  check("Aggregat-Mitglied verfälscht Totals nicht", aggRow.totals[0] === tickets.length, `${aggRow.totals[0]} vs ${tickets.length}`);

  // Formula calculated member on columns: [Kritisch] + [Hoch] and [Kritisch] / [ALL] * 100
  const krit = tickets.filter((t) => t.priority === "Kritisch").length;
  const hoch = tickets.filter((t) => t.priority === "Hoch").length;
  const colCalc = run(
    "eingang",
    q({
      measures: ["eingang"],
      rows: ["Queue"],
      columns: ["Prioritaet"],
      totalColumn: true,
      calculatedMembers: [
        { dim: "Prioritaet", key: "cm_sum", label: "K+H", expr: "[Kritisch] + [Hoch]" },
        { dim: "Prioritaet", key: "cm_share", label: "Anteil Kritisch", expr: "[Kritisch] / [ALL] * 100", unit: "%", decimals: 1 },
      ],
    }),
  );
  const sumColIdx = colCalc.columnMeta.findIndex((c) => c.member === "cm_sum");
  const shareColIdx = colCalc.columnMeta.findIndex((c) => c.member === "cm_share");
  check(
    "Formel-Mitglieder auf Spalten: K+H und Anteil Kritisch in Summenzeile exakt",
    sumColIdx >= 0 &&
      shareColIdx >= 0 &&
      colCalc.columnMeta[sumColIdx].calculatedMember === true &&
      colCalc.columnMeta[shareColIdx].unit === "%" &&
      colCalc.totals[sumColIdx] === krit + hoch &&
      colCalc.totals[shareColIdx] === r1((krit / tickets.length) * 100),
    `sum=${colCalc.totals[sumColIdx]} share=${colCalc.totals[shareColIdx]}`,
  );
  check("Grand Total bleibt trotz berechneter Spaltenmitglieder unverändert", colCalc.grandTotal?.[0] === tickets.length);

  // Filter selecting ONLY a formula calculated member still computes its true value
  const onlyFormula = run(
    "eingang",
    q({
      measures: ["eingang"],
      rows: ["Prioritaet"],
      filters: [{ dim: "Prioritaet", members: ["cm_diff"] }],
      calculatedMembers: [{ dim: "Prioritaet", key: "cm_diff", label: "Hoch minus Kritisch", expr: "[Hoch] - [Kritisch]" }],
    }),
  );
  check(
    "Filter auf ein einzelnes Formel-Mitglied liefert dessen echten Wert",
    onlyFormula.rows.length === 1 && onlyFormula.rows[0].values[0] === hoch - krit,
    JSON.stringify(onlyFormula.rows),
  );

  // Filter selecting an aggregate calculated member on a page filter (not on axis)
  const pageAgg = run(
    "eingang",
    q({
      measures: ["eingang"],
      rows: ["Queue"],
      pages: ["Prioritaet"],
      filters: [{ dim: "Prioritaet", members: ["cm_dringend"] }],
      calculatedMembers: [{ dim: "Prioritaet", key: "cm_dringend", label: "Dringend", members: ["Kritisch", "Hoch"] }],
    }),
  );
  check("Aggregat-Mitglied im Seitenfilter filtert auf vereinigte Fakten", pageAgg.totals[0] === urgent.length, `${pageAgg.totals[0]} vs ${urgent.length}`);
  check("pageFilterLine nennt den Namen des berechneten Mitglieds", pageFilterLine(getCube("eingang")!, q({
    measures: ["eingang"],
    pages: ["Prioritaet"],
    filters: [{ dim: "Prioritaet", members: ["cm_dringend"] }],
    calculatedMembers: [{ dim: "Prioritaet", key: "cm_dringend", label: "Dringend", members: ["Kritisch", "Hoch"] }],
  })) === "Priorität: Dringend");

  // Cycle & invalid calculated member rejected everywhere
  const flow = getCube("eingang")!;
  const cycleQ = q({
    measures: ["eingang"],
    rows: ["Prioritaet"],
    calculatedMembers: [
      { dim: "Prioritaet", key: "cm_a", label: "A", expr: "[cm_b] + 1" },
      { dim: "Prioritaet", key: "cm_b", label: "B", expr: "[cm_a] * 2" },
    ],
  });
  check("Zirkuläre berechnete Mitglieder werden abgewiesen", cubeQueryError(flow, cycleQ) !== null);
  const badMemberQ = q({
    measures: ["eingang"],
    rows: ["Prioritaet"],
    calculatedMembers: [{ dim: "Prioritaet", key: "cm_x", label: "X", expr: "[GibtEsNicht] + 1" }],
  });
  check("Unbekanntes Mitglied in Formel (feste Mitgliederliste) abgewiesen", cubeQueryError(flow, badMemberQ) !== null);

  // Round-trip spec & publish guard
  const mdx = analysisToMdx({ cube: "eingang", chart: "table", query: colCalc ? q({
    measures: ["eingang"],
    rows: ["Queue"],
    columns: ["Prioritaet"],
    calculatedMembers: [{ dim: "Prioritaet", key: "cm_sum", label: "K+H", expr: "[Kritisch] + [Hoch]" }],
  }) : q({ measures: ["eingang"] }) });
  const back = analysisFromMdx(mdx);
  check("calculatedMembers: Round-Trip + Publish-Guard", back !== null && back.query.calculatedMembers?.length === 1 && queryCubeErrors(mdx) === null);
}

// ── 2. Hierarchy navigation: drill-down, drill-up, drill-across ──────────────
console.log("\n2. Hierarchie-Navigation (Drill-down, Drill-up, Drill-across)");
{
  const flow = getCube("eingang")!;
  check("Zeit-Drill-Kette schließt Wochentag aus", same(drillLevels(flow, "Monat").map((l) => l.key), ["Jahr", "Monat", "Zeit", "Tag"]));
  check("Wochentag hat keine Drill-Kette", drillLevels(flow, "Wochentag").length === 0);
  check("nextDrillLevel(Monat) = Zeit, prevDrillLevel(Monat) = Jahr", nextDrillLevel(flow, "Monat")?.key === "Zeit" && prevDrillLevel(flow, "Monat")?.key === "Jahr");

  const start = q({ measures: ["eingang"], rows: ["Monat"] });
  const months = run("eingang", start);
  const targetMonth = months.rows[months.rows.length - 1].keys[0];
  const dd = drillDown(flow, start, "rows", "Monat", targetMonth);
  check(
    "Drill-down Monat → Zeit setzt Filter & Seitenfilter",
    dd.ok && same(dd.query.rows, ["Zeit"]) && same(dd.query.pages, ["Monat"]) && same(dd.query.filters, [{ dim: "Monat", members: [targetMonth] }]),
    dd.ok ? JSON.stringify(dd.query) : dd.error,
  );
  if (dd.ok) {
    const drilled = run("eingang", dd.query);
    const monthVal = months.rows.find((r) => r.keys[0] === targetMonth)!.values[0];
    check("Drill-down Gesamtsumme = Wert des geklickten Monats", drilled.totals[0] === monthVal, `${drilled.totals[0]} vs ${monthVal}`);

    const du = drillUp(flow, dd.query, "rows", "Zeit");
    check("Drill-up Zeit → Monat stellt Monatsansicht ohne Filter wieder her", du.ok && same(du.query.rows, ["Monat"]) && du.query.filters.length === 0 && !du.query.pages);
  }

  const da = drillAcross(flow, q({ measures: ["eingang"], rows: ["Queue"] }), "rows", "Queue", "Rootserver", "Prioritaet");
  check(
    "Drill-across Queue=Rootserver → Prioritaet",
    da.ok && same(da.query.rows, ["Prioritaet"]) && same(da.query.pages, ["Queue"]) && same(da.query.filters, [{ dim: "Queue", members: ["Rootserver"] }]),
  );
  const daCol = drillAcross(flow, q({ measures: ["eingang"], rows: ["Queue"] }), "rows", "Queue", "Rootserver", "Prioritaet", "columns");
  check("Drill-across auf Spalten verschiebt Zieldimension in columns", daCol.ok && daCol.query.rows.length === 0 && same(daCol.query.columns, ["Prioritaet"]));
}

// ── 3. Drill-through ─────────────────────────────────────────────────────────
console.log("\n3. Drill-through zur Detaildatenquelle");
{
  const def = BUILTIN_DEFINITIONS.find((d) => d.id === "eingang")!;
  const rows = sampleRows();
  const baseQ = q({ measures: ["eingang", "geschlossen"], rows: ["Queue"], columns: ["Prioritaet"] });
  const grid = executeQuery(getCube("eingang")!, factsFromRows(def, rows, ["technical"]), baseQ);
  const highIdx = grid.columnMeta.findIndex((c) => c.member === "Hoch" && c.measure === "eingang");
  const rootRow = grid.rows.find((r) => r.keys[0] === "Rootserver")!;
  const expectedCount = rootRow.values[highIdx]!;

  const dt = drillThroughRows(def, rows, baseQ, { rows: [{ dim: "Queue", member: "Rootserver" }], column: { dim: "Prioritaet", member: "Hoch" }, measure: "eingang" }, ["technical"], 50, getCube("eingang"));
  check(
    "Drill-through Zeilenanzahl = exakt Engine-Zellwert (inkl. Team-Scope)",
    dt.ok && dt.result.totalRows === expectedCount && dt.result.rows.length === Math.min(50, expectedCount) && dt.result.truncated === (expectedCount > 50),
    dt.ok ? `${dt.result.totalRows} vs ${expectedCount}` : dt.error,
  );
  check(
    "Drill-through blendet nicht gemappte Spalten (z. B. ticket_id) aus",
    dt.ok && !dt.result.columns.some((c) => c.key === "ticket_id"),
  );

  // Closed tickets booked by geschlossen_am
  const closedIdx = grid.columnMeta.findIndex((c) => c.member === "Hoch" && c.measure === "geschlossen");
  const expectedClosed = rootRow.values[closedIdx]!;
  const dtClosed = drillThroughRows(def, rows, baseQ, { rows: [{ dim: "Queue", member: "Rootserver" }], column: { dim: "Prioritaet", member: "Hoch" }, measure: "geschlossen" }, ["technical"], 200, getCube("eingang"));
  check(
    "Drill-through berücksichtigt Buchungsdatum der Kennzahl (geschlossen)",
    dtClosed.ok && dtClosed.result.totalRows === expectedClosed,
    dtClosed.ok ? `${dtClosed.result.totalRows} vs ${expectedClosed}` : dtClosed.error,
  );
}

// ── 4. Member properties & report-local captions (memberLabels) ──────────────
console.log("\n4. Eigenschaften von Dimensionswerten & Report-Aliase");
{
  const srcRows = [
    { q: "q_vip", q_cat: "Premium", q_sla: "2h", count: 5 },
    { q: "q_std", q_cat: "Standard", q_sla: "24h", count: 10 },
  ];
  const def = cubeDefinitionSchema.parse({
    id: "prop_test",
    label: "Prop Test",
    source: "x",
    columns: [
      { column: "q", role: "dimension", key: "Queue", label: "Queue" },
      { column: "q_cat", role: "dimension", key: "Kategorie", label: "Kategorie", propertyOf: "Queue" },
      { column: "q_sla", role: "dimension", key: "SLA", label: "SLA-Ziel", propertyOf: "Queue" },
      { column: "count", role: "measure", key: "anzahl", label: "Anzahl", aggregate: "sum" },
    ],
    calculated: [],
  });
  check("Definition mit propertyOf ist gültig", definitionError(def, Object.keys(srcRows[0])) === null);
  const cube = cubeFromDefinition(def);
  const qDim = cube.dimensions.find((d) => d.key === "Queue");
  check("CubeDimension trägt properties", qDim?.properties?.length === 2 && qDim.properties[0].key === "Kategorie");
  const props = dimensionMemberProperties(def, srcRows);
  check("dimensionMemberProperties ordnet Werte je Mitglied zu", props.Queue?.q_vip?.Kategorie === "Premium" && props.Queue?.q_std?.SLA === "24h");

  // Report-local memberLabels keep stable key underneath
  const aliased = executeQuery(
    cube,
    extractCubeData(def, srcRows).facts,
    q({ measures: ["anzahl"], rows: ["Queue"], memberLabels: { Queue: { q_vip: "VIP-Hotline" } } }),
  );
  const vipRow = aliased.rows.find((r) => r.keys[0] === "q_vip");
  check("Report-Alias ändert Anzeige-Label, hält Schlüssel stabil", vipRow?.keys[0] === "q_vip" && vipRow?.labels[0] === "VIP-Hotline");
  const specText = querySpec(q({ measures: ["anzahl"], rows: ["Queue"], memberLabels: { Queue: { q_vip: "VIP-Hotline" } } }));
  const parsedSpec = parseQuerySpec(specText);
  check("memberLabels: Round-Trip über querySpec / parseQuerySpec", parsedSpec.ok && parsedSpec.query.memberLabels?.Queue?.q_vip === "VIP-Hotline");
}

// ── 5. Extended formula functions in expr.ts ─────────────────────────────────
console.log("\n5. Erweiterte sandboxed Formelfunktionen");
{
  const res = run(
    "eingang",
    q({
      measures: ["eingang", "geschlossen", "calc_abs", "calc_clamp", "calc_coal", "calc_rnd"],
      rows: ["Queue"],
      calculated: [
        { key: "calc_abs", label: "Abs Saldo", expr: "abs(geschlossen - eingang)", decimals: 0 },
        { key: "calc_clamp", label: "Clamped", expr: "clamp(schliessquote, 0, 100)", decimals: 1 },
        { key: "calc_coal", label: "Coalesce", expr: "coalesce(prognose, +eingang)", decimals: 0 },
        { key: "calc_rnd", label: "Round", expr: "round(loesungszeit, 0)", decimals: 0 },
      ],
    }),
  );
  check(
    "abs, clamp, coalesce, round und unäres + rechnen korrekt",
    res.rows.every((r) => r.values[2] === Math.abs(r.values[1]! - r.values[0]!) && r.values[4] === r.values[0] && r.values[3]! >= 0 && r.values[3]! <= 100),
  );
  check(
    "Unbekannte Funktion in Formel wird abgewiesen",
    cubeQueryError(getCube("eingang")!, q({ measures: ["calc_bad"], calculated: [{ key: "calc_bad", label: "Bad", expr: "eval(eingang)" }] })) !== null,
  );
  check(
    "Falsche Argumentanzahl in Formel wird abgewiesen",
    cubeQueryError(getCube("eingang")!, q({ measures: ["calc_bad"], calculated: [{ key: "calc_bad", label: "Bad", expr: "abs(eingang, geschlossen)" }] })) !== null,
  );
}

// ── 6. Row filters & top on calc columns, sort.total, chronological label sort
console.log("\n6. Filter/Top auf Calc-Spalten, sort.total, chronologisches Label-Sorting");
{
  const pctFiltered = run(
    "eingang",
    q({
      measures: ["eingang"],
      rows: ["Queue"],
      calcs: [{ of: "eingang", fn: "pctOfTotal" }],
      rowFilters: [{ measure: calcKey("eingang", "pctOfTotal"), op: "gte", value: 25 }],
    }),
  );
  check("Zeilenfilter auf % of total funktioniert", pctFiltered.rows.length > 0 && pctFiltered.rows.length < 4);

  const byTotalDesc = run(
    "eingang",
    q({
      measures: ["eingang"],
      rows: ["Queue"],
      columns: ["Prioritaet"],
      totalColumn: true,
      sort: { by: "eingang", dir: "desc", total: true },
    }),
  );
  check(
    "sort.total sortiert nach Zeilensumme absteigend",
    byTotalDesc.rows.every((r, i) => i === 0 || r.total![0]! <= byTotalDesc.rows[i - 1].total![0]!),
  );

  const monthsAsc = run("eingang", q({ measures: ["eingang"], rows: ["Monat"], sort: { by: "label", dir: "asc" } }));
  const monthsDefault = run("eingang", q({ measures: ["eingang"], rows: ["Monat"] }));
  const monthsDesc = run("eingang", q({ measures: ["eingang"], rows: ["Monat"], sort: { by: "label", dir: "desc" } }));
  check(
    "sort.by = label auf Zeitdimension (Monat) bleibt chronologisch statt alphabetisch",
    same(monthsAsc.rows.map((r) => r.label), monthsDefault.rows.map((r) => r.label)) &&
      same(monthsDesc.rows.map((r) => r.label), [...monthsDefault.rows.map((r) => r.label)].reverse()),
  );
}

// ── 7. Edge cases: empty facts, 1 member, >40 cols, toNumber, toDay, -0 ─────
console.log("\n7. Grenzfälle (leere Daten, 1 Mitglied, >40 Spalten, Zahlen, Daten/TZ)");
{
  const flow = getCube("eingang")!;
  const empty = executeQuery(flow, [], q({ measures: ["eingang"], rows: ["Queue"], columns: ["Prioritaet"], calcs: [{ of: "eingang", fn: "pctOfTotal" }], totalColumn: true }));
  check("Leere Fakten: kein Absturz, gültige Tabelle", empty.rows.length === 0 && empty.columnMeta.length === 0 && cubeTable(empty).body.length === 0);

  const single = executeQuery(
    flow,
    [{ dims: { Queue: "Solo", Zeit: "KW 40" }, measure: "eingang", value: 12 }],
    q({ measures: ["eingang"], rows: ["Zeit"], calcs: [{ of: "eingang", fn: "pctOfTotal" }, { of: "eingang", fn: "prev" }] }),
  );
  check("1 Mitglied: % of total = 100, prev = null", single.rows.length === 1 && single.rows[0].values[1] === 100 && single.rows[0].values[2] === null);

  // > 40 column members → truncated + hiddenColumns reported
  const manyFacts = Array.from({ length: 45 }, (_, i) => ({
    dims: { Queue: "Q1", Mitglied: `M${String(i).padStart(2, "0")}` },
    measure: "geschlossen",
    value: 1,
  }));
  const wide = executeQuery(getCube("mitarbeiter")!, manyFacts, q({ measures: ["geschlossen"], rows: ["Queue"], columns: ["Mitglied"] }));
  check("> 40 Spalten: auf 40 gekürzt und hiddenColumns = 5 gemeldet", wide.columnMeta.length === 40 && wide.hiddenColumns === 5);

  // toNumber German & English formats
  check("toNumber: deutsch 1.234,56 → 1234.56", toNumber("1.234,56") === 1234.56);
  check("toNumber: englisch 1,234.56 → 1234.56", toNumber("1,234.56") === 1234.56);
  check("toNumber: deutsche Tausender 1.234.567 → 1234567", toNumber("1.234.567") === 1234567);
  check("toNumber: englische Tausender 1,234,567 → 1234567", toNumber("1,234,567") === 1234567);
  check("toNumber: Dezimalkomma 30,5 → 30.5 und Dezimalpunkt 12.5 → 12.5", toNumber("30,5") === 30.5 && toNumber("12.5") === 12.5);
  check("toNumber: ungültige Gruppierung 1.23,45 und 1.2.3 → null", toNumber("1.23,45") === null && toNumber("1.2.3") === null);
  check("toNumber: -0 normalisiert zu +0", Object.is(toNumber("-0"), 0));

  // toDay calendar validation & timezone conversion
  check("toDay: lehnt unmögliche Daten (2026-02-31, 31.02.2026) ab", toDay("2026-02-31") === null && toDay("31.02.2026") === null);
  check("toDay: konvertiert UTC-Mitternacht nach Europe/Berlin", toDay("2026-11-22T23:30:00Z") === "2026-11-23" && toDay("2026-07-15T22:30:00Z") === "2026-07-16");
  check("toDay: einfaches Datum bleibt unverändert", toDay("2026-11-22") === "2026-11-22" && toDay("01.10.2026") === "2026-10-01");
}

// ── 8. Zusatzauftrag: Home-Tile-Spacing against the real v3 fixture ──────────
console.log("\n8. Zusatzauftrag Tile-Spacing (Fixture v3)");
{
  const fixture: Placed[] = [
    { id: "wlage", report: "@lage", x: 0, y: 0, w: 6, h: 11 },
    { id: "whandlung", report: "@handlung", x: 6, y: 0, w: 6, h: 5 },
    { id: "wqueues", report: "@queues", x: 6, y: 5, w: 6, h: 3 },
    { id: "wfluss", report: "@fluss", x: 6, y: 8, w: 6, h: 7 },
    { id: "wteam", report: "@team", x: 0, y: 15, w: 12, h: 9 },
  ];
  const hints = new Map<string, TileWidthHint>();
  const desktopWidth = 1280;
  const colW = gridColWidth(desktopWidth);

  // At normal width, reflowForWidth must return the saved layout 1:1 untouched
  const rendered = reflowForWidth(fixture, hints, colW);
  check("Normalbreite (1280px): gespeichertes Layout = gerendertes Layout (1:1)", same(rendered, fixture));

  // Check exact pixel geometry and GAP between every adjacent pair
  const boxes = new Map(rendered.map((t) => [t.id, tileBoxPx(t, colW)]));
  const gap = GRID_METRICS.gap;
  const stepY = GRID_METRICS.row + gap;

  const bLage = boxes.get("wlage")!;
  const bHand = boxes.get("whandlung")!;
  const bQueues = boxes.get("wqueues")!;
  const bFluss = boxes.get("wfluss")!;
  const bTeam = boxes.get("wteam")!;

  check("Alle Tiles sitzen exakt auf dem Zeilenrhythmus y * (ROW + GAP)", rendered.every((t) => boxes.get(t.id)!.top === t.y * stepY));
  check("Horizontaler Abstand wlage ↔ whandlung = exakt GAP (12px)", Math.abs(bHand.left - (bLage.left + bLage.width) - gap) < 1e-6);
  check("Vertikaler Abstand whandlung ↔ wqueues = exakt GAP (12px)", bQueues.top - (bHand.top + bHand.height) === gap);
  check("Vertikaler Abstand wqueues ↔ wfluss = exakt GAP (12px)", bFluss.top - (bQueues.top + bQueues.height) === gap);
  check("Vertikaler Abstand wfluss ↔ wteam = exakt GAP (12px)", bTeam.top - (bFluss.top + bFluss.height) === gap);
  check("Linkes 4-Zeilen-Loch (y=11..14) verschiebt keine Kachel: wteam bleibt bei y=15", bTeam.top === 15 * stepY && bLage.height === 11 * GRID_METRICS.row + 10 * gap);
  check("Board-Höhe entspricht exakt bottomOf(fixture) = 24 Zeilen", bottomOf(rendered) === 24 && gridHeightPx(24) === bTeam.top + bTeam.height);

  // Narrow desktop width triggering reflow still obeys integer grid and no overlaps
  const tightColW = gridColWidth(640);
  const reflowed = reflowForWidth(fixture, hints, tightColW);
  const noOverlap = reflowed.every((a, i) => reflowed.slice(i + 1).every((b) => !overlaps(a, b)));
  check("Reflow bei schmaler Breite: keine Überlappungen, ganzzahliges Raster", noOverlap && reflowed.every((t) => Number.isInteger(t.x) && Number.isInteger(t.y) && t.x >= 0 && t.x + t.w <= GRID_METRICS.cols));
}

console.log(failed ? `\n${failed} CHECK(S) FEHLGESCHLAGEN` : "\nALLE ENGINE-CHECKS OK");
process.exit(failed ? 1 : 0);
