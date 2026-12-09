/**
 * Report-builder and engine check: `npm run builder:check`
 *
 * Checks the cube engine against numbers counted directly from the sample ticket
 * table, and the storage format of the report builder (analysis ⇄ MDX tag,
 * publish guard). Exits with code 1 on the first failed check.
 */
import { CUBES, getCube, registerCubes } from "../src/lib/cube/cubes";
import { sampleTickets, weekOf } from "../src/lib/cube/dataset";
import { cleanDefinitionInput, cubeDefinitionSchema, cubeFromDefinition, definitionError, definitionIssueText, factsFromRows, suggestMapping } from "../src/lib/cube/definition";
import { executeQuery } from "../src/lib/cube/engine";
import { sampleFacts } from "../src/lib/cube/facts";
import { queryCubeErrors } from "../src/lib/cube/guard";
import { CALC_FNS, calcKey, cubeQueryError, cubeQuerySchema, EMPTY_QUERY, extendCube, pageFilterLine, parseQuerySpec, querySpec, type CubeQuery } from "../src/lib/cube/query";
import type { CubeDef } from "../src/lib/cube/schema";
import { analysisError, analysisFromMdx, analysisToMdx, CHART_KINDS, CHART_LABEL, chartKindOf, isChartKind, type Analysis } from "../src/lib/report/editor/builder/spec";
import { dropTarget, isRefusal, moveDimension, moveDimensions, setMembers } from "../src/components/report/builder/model";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  console.log(`  ${ok ? "ok  " : "FAIL"} – ${name}${ok || !detail ? "" : ` (${detail})`}`);
  if (!ok) failed++;
}

const q = (input: Partial<CubeQuery> & { measures: string[] }): CubeQuery => cubeQuerySchema.parse(input);
const run = (cubeId: string, query: CubeQuery, team: "basic" | "technical" = "technical") =>
  executeQuery(getCube(cubeId)!, sampleFacts(cubeId, team), query);

console.log("Engine gegen die Ticket-Tabelle");
for (const team of ["technical", "basic"] as const) {
  const tickets = sampleTickets(team);
  const open = tickets.filter((t) => t.closedDay === null);
  const closed = tickets.filter((t) => t.closedDay !== null);

  const total = run("eingang", q({ measures: ["eingang", "geschlossen", "saldo"] }), team).rows[0].values;
  check(`${team}: Eingang gesamt = Anzahl Tickets`, total[0] === tickets.length, `${total[0]} vs ${tickets.length}`);
  check(`${team}: Geschlossen gesamt`, total[1] === closed.length, `${total[1]} vs ${closed.length}`);
  check(`${team}: Saldo = Eingang − Geschlossen`, total[2] === tickets.length - closed.length);

  const stock = run("tickets", q({ measures: ["offene"], rows: ["Queue"], columns: ["Alter"] }), team);
  const cells = stock.rows.reduce((s, r) => s + r.values.reduce<number>((a, v) => a + (v ?? 0), 0), 0);
  check(`${team}: Kreuztabelle Queue × Alter summiert zum Bestand`, cells === open.length, `${cells} vs ${open.length}`);
  check(`${team}: Spaltensummen summieren zum Bestand`, stock.totals.reduce<number>((a, v) => a + (v ?? 0), 0) === open.length);

  const byQueue = run("eingang", q({ measures: ["eingang"], rows: ["Queue"], sort: { by: "eingang", dir: "desc" }, limit: 2 }), team);
  const counts = new Map<string, number>();
  for (const t of tickets) counts.set(t.queue, (counts.get(t.queue) ?? 0) + 1);
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  check(`${team}: Sortierung und Begrenzung (Top 2 Queues)`, byQueue.rows.length === 2 && byQueue.rows[0].label === top[0][0] && byQueue.rows[0].values[0] === top[0][1]);
  check(`${team}: ausgeblendete Zeilen werden gezählt`, byQueue.hiddenRows === counts.size - 2);
  check(`${team}: Gesamt bleibt trotz Begrenzung die Summe aller Zeilen`, byQueue.totals[0] === tickets.length);

  const vip = run("eingang", q({ measures: ["eingang"], filters: [{ dim: "Kundenstatus", members: ["VIP", "SLA-plus"] }] }), team);
  check(`${team}: Filter mit mehreren Werten`, vip.rows[0].values[0] === tickets.filter((t) => t.customer !== "Standard").length);

  const hours = closed.map((t) => t.resolutionHours!);
  const avg = Math.round((hours.reduce((a, b) => a + b, 0) / hours.length) * 10) / 10;
  check(`${team}: Durchschnitt (Ø Lösungszeit)`, run("eingang", q({ measures: ["loesungszeit"] }), team).rows[0].values[0] === avg);

  const weeks = run("eingang", q({ measures: ["eingang"], rows: ["Zeit"] }), team).rows.map((r) => Number(r.label.replace("KW ", "")));
  check(`${team}: Kalenderwochen chronologisch`, weeks.every((w, i) => i === 0 || w > weeks[i - 1]));

  const two = run("tickets", q({ measures: ["offene", "alter_max"], rows: ["Queue", "Prioritaet"] }), team);
  check(`${team}: zwei Zeilen-Dimensionen`, two.rowFields.length === 2 && two.rows.every((r) => r.labels.length === 2));
}

// Everything below is counted from the ticket table with plain array code and
// compared exactly. The rounding and the order of the arithmetic are the ones the
// engine documents (value ÷ sum × 100, one decimal for shares).
const r1 = (v: number): number => Math.round(v * 10) / 10;
const r2 = (v: number): number => Math.round(v * 100) / 100;
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const avgOf = (values: number[]): number => values.reduce((a, b) => a + b, 0) / values.length;

console.log("\nZeilenfilter, Top n, Summen, berechnete Spalten und Kennzahlen gegen die Ticket-Tabelle");
for (const team of ["technical", "basic"] as const) {
  const tickets = sampleTickets(team);
  const closed = tickets.filter((t) => t.closedDay !== null);
  const count = new Map<string, number>();
  for (const t of tickets) count.set(t.queue, (count.get(t.queue) ?? 0) + 1);
  const n = (queue: string): number => count.get(queue) ?? 0;
  const sorted = [...count.values()].sort((a, b) => a - b);

  // the engine's own row order of the queues; every later result must keep it
  const plain = run("eingang", q({ measures: ["eingang"], rows: ["Queue"] }), team);
  const order = plain.rows.map((r) => r.label);
  check(`${team}: Zeilen tragen die Schlüssel der Dimensionswerte`, same([...order].sort(), [...count.keys()].sort()) && plain.rows.every((r) => same(r.keys, [r.label])) && same(plain.rowFields.map((f) => f.key), ["Queue"]));
  const expectRows = (keep: (queue: string) => boolean): string[] => order.filter(keep);

  // row filters
  const gt = run("eingang", q({ measures: ["eingang"], rows: ["Queue"], rowFilters: [{ measure: "eingang", op: "gt", value: sorted[1] }] }), team);
  check(
    `${team}: Zeilenfilter „größer als“`,
    gt.rows.length > 0 && gt.rows.length < order.length && same(gt.rows.map((r) => [r.label, r.values[0]]), expectRows((k) => n(k) > sorted[1]).map((k) => [k, n(k)])),
  );
  const between = run("eingang", q({ measures: ["eingang"], rows: ["Queue"], rowFilters: [{ measure: "eingang", op: "between", value: sorted[1], value2: sorted[2] }] }), team);
  check(`${team}: Zeilenfilter „zwischen“ (Grenzen eingeschlossen)`, same(between.rows.map((r) => r.label), expectRows((k) => n(k) >= sorted[1] && n(k) <= sorted[2])) && between.rows.length >= 2);
  const both = run(
    "eingang",
    q({ measures: ["eingang"], rows: ["Queue"], rowFilters: [{ measure: "eingang", op: "gte", value: sorted[1] }, { measure: "eingang", op: "ne", value: sorted[2] }] }),
    team,
  );
  check(`${team}: mehrere Zeilenfilter gelten gemeinsam`, same(both.rows.map((r) => r.label), expectRows((k) => n(k) >= sorted[1] && n(k) !== sorted[2])));
  check(`${team}: Summe nach Zeilenfilter = Tickets der verbliebenen Zeilen`, gt.totals[0] === tickets.filter((t) => n(t.queue) > sorted[1]).length && gt.hiddenRows === 0);

  // cross table Queue × Priorität: filter on one column, and on the row total
  const high = (queue: string): number => tickets.filter((t) => t.queue === queue && t.priority === "Hoch").length;
  const highSorted = order.map(high).sort((a, b) => a - b);
  const cross = run("eingang", q({ measures: ["eingang"], rows: ["Queue"], columns: ["Prioritaet"] }), team);
  const highCol = cross.columnMeta.findIndex((c) => c.member === "Hoch");
  check(`${team}: Kreuztabelle, Spalte „Hoch“ = Tickets mit Priorität Hoch`, highCol >= 0 && cross.columnField?.key === "Prioritaet" && cross.rows.every((r) => r.values[highCol] === high(r.label)));
  const crossMember = run(
    "eingang",
    q({ measures: ["eingang"], rows: ["Queue"], columns: ["Prioritaet"], rowFilters: [{ measure: "eingang", member: "Hoch", op: "gte", value: highSorted[2] }] }),
    team,
  );
  const keptHigh = cross.rows.map((r) => r.label).filter((k) => high(k) >= highSorted[2]);
  check(`${team}: Zeilenfilter auf eine Spalte der Kreuztabelle`, keptHigh.length < order.length && same(crossMember.rows.map((r) => r.label), keptHigh));
  check(
    `${team}: Spaltensummen der Kreuztabelle nach Zeilenfilter`,
    crossMember.columnMeta.every((c, i) => (crossMember.totals[i] ?? 0) === tickets.filter((t) => keptHigh.includes(t.queue) && t.priority === c.member).length),
  );
  const crossTotal = run(
    "eingang",
    q({ measures: ["eingang"], rows: ["Queue"], columns: ["Prioritaet"], rowFilters: [{ measure: "eingang", op: "lt", value: sorted[2] }] }),
    team,
  );
  check(`${team}: Zeilenfilter ohne Spalte vergleicht die Zeilensumme`, same(crossTotal.rows.map((r) => r.label), cross.rows.map((r) => r.label).filter((k) => n(k) < sorted[2])));

  // top / bottom n
  const ranked = order.map((k, i) => ({ k, i, c: n(k) }));
  const top2 = ranked.slice().sort((a, b) => b.c - a.c || a.i - b.i).slice(0, 2).map((x) => x.k);
  const bottom1 = ranked.slice().sort((a, b) => a.c - b.c || a.i - b.i).slice(0, 1).map((x) => x.k);
  const topQuery = q({ measures: ["eingang", "geschlossen", "loesungszeit", "schliessquote"], rows: ["Queue"], top: { measure: "eingang", n: 2, dir: "top" } });
  const top = run("eingang", topQuery, team);
  check(`${team}: Top 2 Zeilen, in der Reihenfolge der Dimension`, same(top.rows.map((r) => [r.label, r.values[0]]), expectRows((k) => top2.includes(k)).map((k) => [k, n(k)])) && top.hiddenRows === 0);
  const bottom = run("eingang", q({ measures: ["eingang"], rows: ["Queue"], top: { measure: "eingang", n: 1, dir: "bottom" } }), team);
  check(`${team}: Bottom 1 Zeile`, same(bottom.rows.map((r) => [r.label, r.values[0]]), bottom1.map((k) => [k, n(k)])));

  // totals after top n: aggregated again from the tickets of the two rows (count, average, ratio)
  const keptTickets = tickets.filter((t) => top2.includes(t.queue));
  const keptClosed = keptTickets.filter((t) => t.closedDay !== null);
  const expectedTotals = [keptTickets.length, keptClosed.length, r1(avgOf(keptClosed.map((t) => t.resolutionHours!))), r1((keptClosed.length / keptTickets.length) * 100)];
  check(`${team}: Summen nach Top 2 = Zahlen der verbliebenen Zeilen (Anzahl, Ø, Quote)`, same(top.totals, expectedTotals), `${JSON.stringify(top.totals)} vs ${JSON.stringify(expectedTotals)}`);
  const untouched = run("eingang", q({ measures: ["eingang"], rows: ["Queue"], top: { measure: "eingang", n: 50, dir: "top" } }), team);
  check(`${team}: Top n ohne entfernte Zeile lässt Zeilen und Summe unverändert`, same(untouched.rows, plain.rows) && untouched.totals[0] === tickets.length);

  // % of total
  const pct = run("eingang", q({ measures: ["eingang"], rows: ["Queue"], calcs: [{ of: "eingang", fn: "pctOfTotal" }] }), team);
  const pctMeta = pct.columnMeta[1];
  check(
    `${team}: Spalte „% of total“ steht hinter ihrer Kennzahl`,
    pct.columnMeta.length === 2 && pctMeta.measure === calcKey("eingang", "pctOfTotal") && pctMeta.calc === "pctOfTotal" && pctMeta.of === "eingang" && pctMeta.label === "Eingang %" && pctMeta.unit === "%" && pctMeta.decimals === 1 && pct.columnMeta[0].calc === undefined,
  );
  check(`${team}: % of total = Anteil der Queue an allen Tickets`, pct.rows.every((r) => r.values[1] === r1((n(r.label) / tickets.length) * 100)) && same(pct.rows.map((r) => r.values[0]), plain.rows.map((r) => r.values[0])));
  const pctSum = pct.rows.reduce((s, r) => s + (r.values[1] ?? 0), 0);
  check(`${team}: % of total summiert zu 100`, Math.abs(pctSum - 100) <= 0.05 * pct.rows.length + 1e-9 && pct.totals[1] === 100 && pct.totals[0] === tickets.length, String(pctSum));
  const pctTop = run("eingang", q({ measures: ["eingang"], rows: ["Queue"], calcs: [{ of: "eingang", fn: "pctOfTotal" }], top: { measure: "eingang", n: 2, dir: "top" } }), team);
  check(
    `${team}: % of total nach Top 2 bezieht sich auf die verbliebenen Zeilen`,
    pctTop.rows.length === 2 && pctTop.rows.every((r) => r.values[1] === r1((n(r.label) / keptTickets.length) * 100)) && pctTop.totals[0] === keptTickets.length && pctTop.totals[1] === 100,
  );

  // cumulative sum and previous period over the calendar weeks
  const weeks = [...new Set(tickets.map((t) => weekOf(t.createdDay)))]; // the tickets are sorted by arrival
  const perWeek = weeks.map((w) => tickets.filter((t) => weekOf(t.createdDay) === w).length);
  const series = run(
    "eingang",
    q({ measures: ["eingang"], rows: ["Zeit"], calcs: [{ of: "eingang", fn: "cumulative" }, { of: "eingang", fn: "prev" }, { of: "eingang", fn: "prevChange" }, { of: "eingang", fn: "prevChangePct" }] }),
    team,
  );
  check(
    `${team}: Namen der berechneten Spalten`,
    same(series.columns, ["Eingang", "Cumulative Eingang", "Eingang Previous Period", "Eingang Previous Period change", "Eingang Previous Period change %"]) &&
      same(series.columnMeta.map((c) => c.measureLabel), series.columns) &&
      series.columnMeta[4].unit === "%",
  );
  let running = 0;
  const expectedSeries = perWeek.map((c, i) => {
    running += c;
    const p = i === 0 ? null : perWeek[i - 1];
    return [c, running, p, p === null ? null : c - p, p === null || p === 0 ? null : r1(((c - p) / p) * 100)];
  });
  check(`${team}: Wochen wie in der Ticket-Tabelle`, same(series.rows.map((r) => r.label), weeks) && weeks.length >= 16);
  check(`${team}: kumulierte Summe je Woche`, same(series.rows.map((r) => r.values[1]), expectedSeries.map((e) => e[1])));
  check(`${team}: letzte kumulierte Summe = Gesamtsumme`, series.rows[series.rows.length - 1].values[1] === tickets.length && series.totals[0] === tickets.length);
  check(`${team}: Vorperiode, Änderung und Änderung in % je Woche`, same(series.rows.map((r) => r.values), expectedSeries) && series.rows[0].values[2] === null);
  check(`${team}: laufende Spalten haben keine Summe`, same(series.totals.slice(1), [null, null, null, null]));

  // the running columns belong to the member of the dimension: a filter or a sort afterwards does not change them
  const late = run(
    "eingang",
    q({ measures: ["eingang"], rows: ["Zeit"], calcs: [{ of: "eingang", fn: "cumulative" }, { of: "eingang", fn: "prev" }], top: { measure: "eingang", n: 3, dir: "top" }, sort: { by: calcKey("eingang", "cumulative"), dir: "desc" } }),
    team,
  );
  check(
    `${team}: kumulierte Summe bleibt nach Top n und Sortierung der Wert der Woche`,
    late.rows.length === 3 &&
      late.rows.every((r) => same(r.values, expectedSeries[weeks.indexOf(r.label)].slice(0, 3))) &&
      late.rows.every((r, i) => i === 0 || r.values[1]! <= late.rows[i - 1].values[1]!),
  );

  // two row dimensions: every queue is a series of its own
  const cell = new Map<string, number>();
  for (const t of tickets) cell.set(`${t.queue}|${weekOf(t.createdDay)}`, (cell.get(`${t.queue}|${weekOf(t.createdDay)}`) ?? 0) + 1);
  const grouped = run("eingang", q({ measures: ["eingang"], rows: ["Queue", "Zeit"], calcs: [{ of: "eingang", fn: "cumulative" }, { of: "eingang", fn: "prev" }] }), team);
  let groupOk = grouped.rows.length === cell.size;
  let sum = 0;
  let prev: number | null = null;
  grouped.rows.forEach((r, i) => {
    const first = i === 0 || grouped.rows[i - 1].keys[0] !== r.keys[0];
    const last = i === grouped.rows.length - 1 || grouped.rows[i + 1].keys[0] !== r.keys[0];
    if (first) {
      sum = 0;
      prev = null;
    }
    const c = cell.get(`${r.keys[0]}|${r.keys[1]}`) ?? -1;
    sum += c;
    if (!same(r.values, [c, sum, prev])) groupOk = false;
    if (last && r.values[1] !== n(r.keys[0])) groupOk = false;
    prev = c;
  });
  check(`${team}: zwei Zeilen-Dimensionen – kumulierte Summe und Vorperiode beginnen je Queue neu`, groupOk);

  // report-specific calculated measures
  const closedIn = (queue: string): number => closed.filter((t) => t.queue === queue).length;
  const own = run(
    "eingang",
    q({
      measures: ["calc_offen_quote", "eingang"],
      rows: ["Queue"],
      calculated: [{ key: "calc_offen_quote", label: "Offen-Quote", expr: "(eingang - geschlossen) / eingang * 100", unit: "%", decimals: 2 }],
    }),
    team,
  );
  check(
    `${team}: berechnete Kennzahl des Reports = von Hand gerechnet`,
    own.rows.every((r) => r.values[0] === r2(((n(r.label) - closedIn(r.label)) / n(r.label)) * 100) && r.values[1] === n(r.label)) &&
      own.totals[0] === r2(((tickets.length - closed.length) / tickets.length) * 100),
  );
  check(`${team}: Name, Einheit und Rundung der berechneten Kennzahl`, own.columnMeta[0].label === "Offen-Quote" && own.columnMeta[0].unit === "%" && own.columnMeta[0].decimals === 2 && own.columnMeta[0].calc === undefined);
  const forward = run(
    "eingang",
    q({
      measures: ["calc_doppelt"],
      rows: ["Queue"],
      calculated: [
        { key: "calc_doppelt", label: "Doppelt offen", expr: "calc_offen * 2", decimals: 0 },
        { key: "calc_offen", label: "Offen", expr: "eingang - geschlossen", decimals: 0 },
      ],
    }),
    team,
  );
  check(`${team}: berechnete Kennzahl verweist auf eine später definierte`, forward.rows.every((r) => r.values[0] === 2 * (n(r.label) - closedIn(r.label))) && forward.totals[0] === 2 * (tickets.length - closed.length));
  const ownSorted = run(
    "eingang",
    q({
      measures: ["calc_offen"],
      rows: ["Queue"],
      calculated: [{ key: "calc_offen", label: "Offen", expr: "eingang - geschlossen", decimals: 0 }],
      calcs: [{ of: "calc_offen", fn: "pctOfTotal" }],
      rowFilters: [{ measure: "calc_offen", op: "gt", value: 0 }],
      sort: { by: "calc_offen", dir: "desc" },
    }),
    team,
  );
  const openIn = (queue: string): number => n(queue) - closedIn(queue);
  const openQueues = order.filter((k) => openIn(k) > 0);
  const openTotal = openQueues.reduce((s, k) => s + openIn(k), 0);
  check(
    `${team}: berechnete Kennzahl mit Zeilenfilter, Sortierung und % of total`,
    ownSorted.rows.length === openQueues.length &&
      ownSorted.rows.every((r, i) => r.values[0] === openIn(r.label) && r.values[1] === r1((openIn(r.label) / openTotal) * 100) && (i === 0 || r.values[0]! <= ownSorted.rows[i - 1].values[0]!)) &&
      ownSorted.totals[0] === openTotal,
  );

  // "Nonempty" off: members without data. Search the ticket table for a filter that leaves some queue without an active Ticket.
  const open = tickets.filter((t) => t.closedDay === null);
  const openQueueSet = [...new Set(open.map((t) => t.queue))].sort();
  let found: { filters: CubeQuery["filters"]; withData: string[] } | null = null;
  search: for (const priority of ["Kritisch", "Hoch", "Mittel", "Niedrig"]) {
    for (const customer of ["VIP", "SLA-plus", "Standard"]) {
      for (const channel of ["Chat", "Telefon", "Webformular", "E-Mail"]) {
        const withData = [...new Set(open.filter((t) => t.priority === priority && t.customer === customer && t.channel === channel).map((t) => t.queue))].sort();
        if (withData.length > 0 && withData.length < openQueueSet.length) {
          found = { filters: [{ dim: "Prioritaet", members: [priority] }, { dim: "Kundenstatus", members: [customer] }, { dim: "Kanal", members: [channel] }], withData };
          break search;
        }
      }
    }
  }
  if (!found) {
    check(`${team}: Mitglieder ohne Daten (kein passender Filter in der Ticket-Tabelle gefunden)`, false);
  } else {
    const { filters, withData } = found;
    const dense = run("tickets", q({ measures: ["offene", "alter_avg"], rows: ["Queue"], filters }), team);
    const sparse = run("tickets", q({ measures: ["offene", "alter_avg"], rows: ["Queue"], filters, showEmpty: true }), team);
    check(`${team}: ohne „leere anzeigen“ nur Queues mit Daten`, same(dense.rows.map((r) => r.label).sort(), withData));
    check(
      `${team}: „leere anzeigen“ listet alle Queues des Bestands, die zusätzlichen ohne Wert`,
      same(sparse.rows.map((r) => r.label).sort(), openQueueSet) &&
        sparse.rows.every((r) => (withData.includes(r.label) ? same(r, dense.rows.find((d) => d.label === r.label)) : same(r.values, [null, null]))) &&
        same(sparse.totals, dense.totals),
    );
    const own2 = run("tickets", q({ measures: ["offene"], rows: ["Queue"], filters: [...filters, { dim: "Queue", members: [openQueueSet[0], "gibt es nicht"] }], showEmpty: true }), team);
    check(`${team}: „leere anzeigen“ beachtet den Filter auf die Zeilen-Dimension selbst`, same(own2.rows.map((r) => r.label), [openQueueSet[0]]));
    const twoDense = run("tickets", q({ measures: ["offene"], rows: ["Queue", "Prioritaet"], filters: filters.slice(1) }), team);
    const twoSparse = run("tickets", q({ measures: ["offene"], rows: ["Queue", "Prioritaet"], filters: filters.slice(1), showEmpty: true }), team);
    check(`${team}: „leere anzeigen“ wirkt nur bei genau einer Zeilen-Dimension`, same(twoSparse.rows, twoDense.rows));
    const sparseFiltered = run("tickets", q({ measures: ["offene"], rows: ["Queue"], filters, showEmpty: true, rowFilters: [{ measure: "offene", op: "gte", value: 0 }] }), team);
    check(`${team}: Zeilen ohne Wert bestehen keinen Zeilenfilter`, same(sparseFiltered.rows.map((r) => r.label).sort(), withData));
  }

  // sort by one column of a cross table
  const byHigh = run("eingang", q({ measures: ["eingang"], rows: ["Queue"], columns: ["Prioritaet"], sort: { by: "eingang", dir: "desc", member: "Hoch" } }), team);
  const crossOrder = cross.rows.map((r) => r.label);
  check(
    `${team}: Sortierung nach einer Spalte der Kreuztabelle`,
    same(byHigh.rows.map((r) => r.label), crossOrder.map((k, i) => ({ k, i })).sort((a, b) => high(b.k) - high(a.k) || a.i - b.i).map((x) => x.k)),
  );
  let unknownOk = false;
  try {
    const unknown = run("eingang", q({ measures: ["eingang"], rows: ["Queue"], columns: ["Prioritaet"], sort: { by: "eingang", dir: "desc", member: "gibt es nicht" } }), team);
    unknownOk = same(unknown.rows, cross.rows);
  } catch {
    unknownOk = false;
  }
  check(`${team}: Sortierung nach unbekannter Spalte wirft nicht und lässt die Reihenfolge`, unknownOk);

  // total column of a cross table
  const wide = run("eingang", q({ measures: ["eingang", "loesungszeit"], rows: ["Queue"], columns: ["Prioritaet"], totalColumn: true }), team);
  const cellsOf = (values: (number | null)[], measure: string): number => values.reduce<number>((s, v, i) => s + (wide.columnMeta[i].measure === measure ? (v ?? 0) : 0), 0);
  check(`${team}: Summenspalte einer Summen-Kennzahl = Summe der Zellen = Tickets der Queue`, wide.rows.every((r) => r.total?.[0] === cellsOf(r.values, "eingang") && r.total[0] === n(r.label)));
  check(
    `${team}: Summenspalte eines Durchschnitts ist der Durchschnitt der Zeile, nicht die Summe der Zellen`,
    wide.rows.every((r) => r.total?.[1] === r1(avgOf(closed.filter((t) => t.queue === r.label).map((t) => t.resolutionHours!))) && r.total[1] !== cellsOf(r.values, "loesungszeit")),
  );
  check(`${team}: Gesamtsumme der Summenspalte`, same(wide.grandTotal, [tickets.length, r1(avgOf(closed.map((t) => t.resolutionHours!)))]) && wide.show.totalColumn && wide.show.totalRow);
  check(
    `${team}: zweistufige Spaltenköpfe (Mitglied und Kennzahl)`,
    wide.columnMeta.every((c, i) => c.memberLabel === c.member && c.measureLabel === (i % 2 === 0 ? "Eingang" : "Ø Lösungszeit") && c.label === `${c.memberLabel} · ${c.measureLabel}`),
  );
  const narrow = run("eingang", q({ measures: ["eingang"], rows: ["Queue"], columns: ["Prioritaet"], totalRow: false }), team);
  const flat = run("eingang", q({ measures: ["eingang"], rows: ["Queue"], totalColumn: true }), team);
  check(
    `${team}: ohne Summenspalte keine Zeilensummen; Schalter für Summenzeile und -spalte`,
    narrow.rows.every((r) => r.total === undefined) && narrow.grandTotal === undefined && same(narrow.show, { totalRow: false, totalColumn: false }) && flat.rows.every((r) => r.total === undefined) && same(flat.show, { totalRow: true, totalColumn: false }),
  );
  const labelled = run("tickets", q({ measures: ["offene"], rows: ["Alter"], columns: ["Zuweisung"] }), team);
  check(
    `${team}: Schlüssel und Namen der Dimensionswerte getrennt`,
    labelled.rows.every((r) => ["unter24h", "24-48h", "2-7d", "ueber7d"].includes(r.keys[0]) && r.keys[0] !== r.labels[0]) && labelled.columnMeta.every((c) => ["zugewiesen", "offen"].includes(c.member!) && c.memberLabel !== c.member),
  );
}

console.log("\nAbgewiesene Abfragen");
const rejects = (cubeId: string, query: CubeQuery): boolean => {
  try {
    run(cubeId, query);
    return false;
  } catch {
    return true;
  }
};
check("unbekannte Kennzahl", rejects("tickets", q({ measures: ["kaese"] })));
check("unbekannte Dimension", rejects("tickets", q({ measures: ["offene"], rows: ["Zebra"] })));
check("Dimension doppelt (Zeilen und Spalten)", rejects("tickets", q({ measures: ["offene"], rows: ["Queue"], columns: ["Queue"] })));
check("unbekannter Filterwert", rejects("tickets", q({ measures: ["offene"], filters: [{ dim: "Alter", members: ["uralt"] }] })));
check("Sortierung nach nicht gewählter Kennzahl", rejects("tickets", q({ measures: ["offene"], sort: { by: "alter_avg", dir: "asc" } })));
check("mehr als zwei Zeilen-Dimensionen", !cubeQuerySchema.safeParse({ measures: ["offene"], rows: ["Queue", "Alter", "Kanal"] }).success);

// The new keys: every broken query must come back as a message from `cubeQueryError`
// and from the publish guard – neither may throw – and the engine must refuse to run it.
const tagOf = (cubeId: string, query: CubeQuery): string => `<QueryCube cube="${cubeId}" spec='${querySpec(query)}' chart="table" />`;
function rejectedEverywhere(cube: CubeDef, query: CubeQuery): string {
  try {
    if (typeof cubeQueryError(cube, query) !== "string") return "cubeQueryError meldet nichts";
  } catch {
    return "cubeQueryError wirft";
  }
  try {
    if (typeof queryCubeErrors(tagOf(cube.id, query)) !== "string") return "Publish-Guard meldet nichts";
  } catch {
    return "Publish-Guard wirft";
  }
  try {
    if (analysisFromMdx(tagOf(cube.id, query)) !== null) return "analysisFromMdx liest die Abfrage";
    if (typeof analysisError({ cube: cube.id, query, chart: "table" }) !== "string") return "analysisError meldet nichts";
  } catch {
    return "Baukasten-Format wirft";
  }
  try {
    executeQuery(cube, [], query);
    return "Engine führt die Abfrage aus";
  } catch {
    return "";
  }
}
const flow = getCube("eingang")!;
const calcA = { key: "calc_a", label: "A", expr: "calc_b + 1" };
const broken: Record<string, CubeQuery> = {
  "Kreisbezug zwischen berechneten Kennzahlen": q({ measures: ["calc_a"], calculated: [calcA, { key: "calc_b", label: "B", expr: "calc_a * 2" }] }),
  "berechnete Kennzahl bezieht sich auf sich selbst": q({ measures: ["eingang"], calculated: [{ key: "calc_a", label: "A", expr: "calc_a + 1" }] }),
  "Kreisbezug über drei berechnete Kennzahlen": q({
    measures: ["eingang"],
    calculated: [calcA, { key: "calc_b", label: "B", expr: "calc_c - eingang" }, { key: "calc_c", label: "C", expr: "(calc_a) / 2" }],
  }),
  "Schlüssel einer berechneten Kennzahl doppelt": q({ measures: ["eingang"], calculated: [{ key: "calc_a", label: "A", expr: "eingang" }, { key: "calc_a", label: "B", expr: "geschlossen" }] }),
  "unbekannte Kennzahl in der Formel": q({ measures: ["eingang"], calculated: [{ key: "calc_a", label: "A", expr: "eingang - kaese" }] }),
  "unvollständige Formel": q({ measures: ["eingang"], calculated: [{ key: "calc_a", label: "A", expr: "eingang +" }] }),
  "Formel mit nicht geschlossener Klammer": q({ measures: ["eingang"], calculated: [{ key: "calc_a", label: "A", expr: "(eingang" }] }),
  "Formel mit unzulässigem Zeichen": q({ measures: ["eingang"], calculated: [{ key: "calc_a", label: "A", expr: "eingang; process.exit(1)" }] }),
  "Zeilenfilter auf nicht gewählte Kennzahl": q({ measures: ["eingang"], rows: ["Queue"], rowFilters: [{ measure: "geschlossen", op: "gt", value: 1 }] }),
  "Zeilenfilter „zwischen“ ohne zweiten Wert": q({ measures: ["eingang"], rows: ["Queue"], rowFilters: [{ measure: "eingang", op: "between", value: 1 }] }),
  "Zeilenfilter auf eine Spalte ohne Spalten-Dimension": q({ measures: ["eingang"], rows: ["Queue"], rowFilters: [{ measure: "eingang", member: "Hoch", op: "gt", value: 1 }] }),
  "Top n nach nicht gewählter Kennzahl": q({ measures: ["eingang"], rows: ["Queue"], top: { measure: "saldo", n: 3, dir: "top" } }),
  "Top n nach einer Spalte ohne Spalten-Dimension": q({ measures: ["eingang"], rows: ["Queue"], top: { measure: "eingang", member: "Hoch", n: 3, dir: "top" } }),
  "berechnete Spalte zu nicht gewählter Kennzahl": q({ measures: ["eingang"], rows: ["Queue"], calcs: [{ of: "geschlossen", fn: "cumulative" }] }),
  "berechnete Spalte doppelt": q({ measures: ["eingang"], rows: ["Queue"], calcs: [{ of: "eingang", fn: "prev" }, { of: "eingang", fn: "prev" }] }),
  "Seitenfilter auf unbekannte Dimension": q({ measures: ["eingang"], pages: ["Zebra"] }),
  "Sortierung nach nicht vorhandener berechneter Spalte": q({ measures: ["eingang"], rows: ["Queue"], calcs: [{ of: "eingang", fn: "prev" }], sort: { by: calcKey("eingang", "cumulative"), dir: "asc" } }),
  "Sortierung nach einer Spalte ohne Spalten-Dimension": q({ measures: ["eingang"], rows: ["Queue"], sort: { by: "eingang", dir: "asc", member: "Hoch" } }),
};
for (const [name, query] of Object.entries(broken)) {
  const why = rejectedEverywhere(flow, query);
  check(`${name}: abgewiesen, ohne zu werfen`, why === "", why);
}

// A key collision with the cube needs a cube that owns a "calc_…" key; the guard only knows registered cubes.
const clash: CubeDef = {
  id: "kollision",
  label: "Kollision",
  description: "",
  dimensions: [{ key: "calc_dim", label: "Dimension" }],
  measures: [{ key: "calc_summe", label: "Summe", aggregate: "sum" }],
};
registerCubes([clash]);
for (const key of ["calc_summe", "calc_dim"]) {
  const why = rejectedEverywhere(clash, q({ measures: ["calc_summe"], calculated: [{ key, label: "Neu", expr: "calc_summe * 2" }] }));
  check(`Schlüssel „${key}“ einer berechneten Kennzahl ist im Cube schon vergeben: abgewiesen, ohne zu werfen`, why === "", why);
}
const free = q({ measures: ["calc_neu"], calculated: [{ key: "calc_neu", label: "Neu", expr: "calc_summe * 2" }] });
const freeResult = executeQuery(clash, [{ dims: { calc_dim: "x" }, measure: "calc_summe", value: 21 }], free);
check("freier Schlüssel im selben Cube wird angenommen und gerechnet", cubeQueryError(clash, free) === null && queryCubeErrors(tagOf(clash.id, free)) === null && freeResult.rows[0].values[0] === 42);
registerCubes([]);

const extended = extendCube(flow, q({ measures: ["eingang"], calculated: [{ key: "calc_neu", label: "Neu", expr: "eingang * 2", unit: "Stk", decimals: 3 }] }));
check(
  "extendCube hängt die berechnete Kennzahl an eine Kopie des Cubes",
  "cube" in extended &&
    extended.cube !== flow &&
    same(extended.cube.measures[extended.cube.measures.length - 1], { key: "calc_neu", label: "Neu", calculated: "eingang * 2", from: "eingang * 2", unit: "Stk", decimals: 3 }) &&
    !flow.measures.some((m) => m.key === "calc_neu") &&
    !getCube("eingang")!.measures.some((m) => m.key.startsWith("calc_")),
);
check(
  "Schema weist ungültige Werte der neuen Schlüssel ab",
  [
    { measures: ["eingang"], calculated: [{ key: "offen", label: "A", expr: "eingang" }] },
    { measures: ["eingang"], calculated: [{ key: "calc_A", label: "A", expr: "eingang" }] },
    { measures: ["eingang"], calculated: [{ key: "calc_a", label: " ", expr: "eingang" }] },
    { measures: ["eingang"], calculated: [{ key: "calc_a", label: "A", expr: "eingang", decimals: 9 }] },
    { measures: ["eingang"], top: { measure: "eingang", n: 0, dir: "top" } },
    { measures: ["eingang"], top: { measure: "eingang", n: 501, dir: "top" } },
    { measures: ["eingang"], rowFilters: [{ measure: "eingang", op: "like", value: 1 }] },
    { measures: ["eingang"], rowFilters: [{ measure: "eingang", op: "gt", value: "1" }] },
    { measures: ["eingang"], calcs: [{ of: "eingang", fn: "median" }] },
    { measures: ["eingang"], pages: ["a", "b", "c", "d", "e", "f", "g", "h", "i"] },
  ].every((input) => !cubeQuerySchema.safeParse(input).success),
);
check(
  "gültige neue Schlüssel werden angenommen (Seitenfilter auch auf Zeilen-Dimension, Sortierung nach berechneter Spalte)",
  cubeQueryError(flow, q({ measures: ["eingang"], rows: ["Queue"], pages: ["Queue", "Team"], calcs: [{ of: "eingang", fn: "cumulative" }], sort: { by: calcKey("eingang", "cumulative"), dir: "desc" } })) === null,
);

console.log("\nSpeicherformat des Baukastens");
const samples: Analysis[] = [];
for (const cube of CUBES) {
  const measures = cube.measures.filter((m) => !m.hidden).map((m) => m.key);
  const dims = cube.dimensions.map((d) => d.key);
  for (const chart of CHART_KINDS) {
    samples.push({ cube: cube.id, chart, query: q({ measures: measures.slice(0, 2), rows: dims.slice(0, 1) }) });
  }
  samples.push({
    cube: cube.id,
    chart: "table",
    title: "Titel mit 'Apostroph' & <Zeichen>",
    description: "Beschreibung",
    query: q({
      measures,
      rows: dims.slice(0, 2),
      columns: dims.slice(2, 3),
      filters: dims[3] ? [{ dim: dims[3], members: ["O'Brien <b>", "a&b"] }] : [],
      sort: { by: measures[0], dir: "desc" },
      limit: 10,
    }),
  });
}
let roundTrips = 0;
for (const a of samples) {
  const mdx = analysisToMdx(a);
  const back = analysisFromMdx(mdx);
  const cube = getCube(a.cube)!;
  // filter members of dimensions with a fixed member list are validated; skip those samples for the round trip
  const fixed = a.query.filters.some((f) => cube.dimensions.find((d) => d.key === f.dim)?.members);
  if (fixed) continue;
  const same = back !== null && JSON.stringify(back.query) === JSON.stringify(a.query) && back.chart === a.chart && back.cube === a.cube;
  if (!same) check(`Round-Trip ${a.cube}/${a.chart}`, false, mdx);
  else roundTrips++;
  if (queryCubeErrors(mdx) !== null) check(`Publish-Guard akzeptiert ${a.cube}/${a.chart}`, false, queryCubeErrors(mdx) ?? "");
  if (/<QueryCube[^>]*>[^]*</.test(mdx.slice(1))) check(`genau ein Tag ${a.cube}/${a.chart}`, false, mdx);
}
check(`${roundTrips} Auswertungen: speichern → lesen ergibt dieselbe Auswertung`, roundTrips > 20);

// Stored reports: the text of a query without the new keys must not change by a single byte
// (it is also the key under which a report page finds its result).
const oldQuery = q({ measures: ["offene"], rows: ["Queue"], columns: ["Alter"], filters: [{ dim: "Prioritaet", members: ["Kritisch", "Hoch"] }], sort: { by: "offene", dir: "desc" }, limit: 10 });
const oldSpec = `{"measures":["offene"],"rows":["Queue"],"columns":["Alter"],"filters":[{"dim":"Prioritaet","members":["Kritisch","Hoch"]}],"sort":{"by":"offene","dir":"desc"},"limit":10}`;
const escapedSpec = `{"measures":["eingang"],"filters":[{"dim":"Queue","members":["O\\u0027Brien \\u003cb\\u003e","a\\u0026b"]}]}`;
check(
  "alte Abfrage: spec bleibt Byte für Byte gleich",
  querySpec(oldQuery) === oldSpec && querySpec(q({ measures: ["offene"] })) === `{"measures":["offene"]}` && querySpec(q({ measures: ["eingang"], filters: [{ dim: "Queue", members: ["O'Brien <b>", "a&b"] }] })) === escapedSpec,
  querySpec(oldQuery),
);
const reread = [oldSpec, escapedSpec, `{"measures":["offene"]}`].map((text) => {
  const parsed = parseQuerySpec(text);
  return parsed.ok && querySpec(parsed.query) === text && !Object.keys(parsed.query).some((k) => !["measures", "rows", "columns", "filters", "sort", "limit"].includes(k));
});
check("alte Abfrage: lesen → schreiben ändert nichts und fügt keinen Schlüssel hinzu", reread.every(Boolean));
check(
  "alter Baustein: das Tag bleibt Byte für Byte gleich",
  analysisToMdx({ cube: "tickets", chart: "bar", title: "Bestand", query: oldQuery }) === `<QueryCube cube="tickets" spec='${oldSpec}' chart="bar" title="Bestand" />`,
);

// eazyBI-style chart options: data labels and the axes options are flat attributes
const withOpts: Analysis = { cube: "eingang", chart: "bar", labels: true, axis: { title: "Eingang (Stk)", min: 0, max: 100, step: 10 }, query: q({ measures: ["eingang"], rows: ["Queue"] }) };
const optsMdx = analysisToMdx(withOpts);
check(
  "Data Labels und Achsenoptionen: das Tag trägt labels= und axis*-Attribute",
  optsMdx.includes('labels="on"') && optsMdx.includes('axisTitle="Eingang (Stk)"') && optsMdx.includes('axisMin="0"') && optsMdx.includes('axisMax="100"') && optsMdx.includes('axisStep="10"'),
  optsMdx,
);
const backOpts = analysisFromMdx(optsMdx);
check(
  "Data Labels und Achsenoptionen: speichern → lesen",
  backOpts !== null && backOpts.labels === true && backOpts.axis?.title === "Eingang (Stk)" && backOpts.axis?.min === 0 && backOpts.axis?.max === 100 && backOpts.axis?.step === 10,
);
check("Data Labels und Achsenoptionen: zweites Speichern ist Byte für Byte gleich", backOpts !== null && analysisToMdx(backOpts) === optsMdx);
check(
  "ohne Optionen: das Tag bleibt unverändert (alte Reports)",
  analysisToMdx({ cube: "eingang", chart: "bar", query: q({ measures: ["eingang"] }) }) === `<QueryCube cube="eingang" spec='{"measures":["eingang"]}' chart="bar" />`,
);
const badAxis = analysisFromMdx(`<QueryCube cube="eingang" spec='{"measures":["eingang"]}' chart="bar" labels="on" axisTitle="   " axisMin="abc" axisStep="5" />`);
check(
  "ungültige Achsenwerte werden beim Lesen verworfen",
  badAxis !== null && badAxis.labels === true && badAxis.axis?.min === undefined && badAxis.axis?.title === undefined && badAxis.axis?.step === 5,
);

// Every new key on its own, then all together: write → read gives the same query, the guard accepts it, the engine runs it.
const crossBase = { measures: ["eingang", "geschlossen"], rows: ["Zeit"], columns: ["Prioritaet"] };
const ownMeasure = { key: "calc_offen", label: `Offen 'neu' <b> & "mehr" chart=`, expr: "eingang - geschlossen", unit: "Stk", decimals: 0 };
const newKeys: Record<string, Partial<CubeQuery>> = {
  sort: { sort: { by: "eingang", dir: "desc", member: "Hoch" } },
  pages: { pages: ["Team", "Queue", "Zeit"], filters: [{ dim: "Team", members: ["technical"] }] },
  showEmpty: { showEmpty: true },
  rowFilters: { rowFilters: [{ measure: "eingang", member: "Hoch", op: "between", value: 1.5, value2: 9999 }, { measure: "geschlossen", op: "ne", value: -3 }] },
  top: { top: { measure: "eingang", member: "Hoch", n: 5, dir: "bottom" } },
  calcs: { calcs: CALC_FNS.map((fn) => ({ of: "eingang", fn })), sort: { by: calcKey("eingang", "prevChangePct"), dir: "asc" } },
  calculated: { measures: ["eingang", "calc_offen"], calculated: [ownMeasure] },
  totalRow: { totalRow: false },
  totalColumn: { totalColumn: true },
};
newKeys["alle zusammen"] = Object.assign({}, ...Object.values(newKeys), {
  measures: ["eingang", "geschlossen", "calc_offen"],
  sort: { by: calcKey("eingang", "cumulative"), dir: "desc", member: "Hoch" },
}) as Partial<CubeQuery>;
for (const [name, extra] of Object.entries(newKeys)) {
  let why = "";
  try {
    const a: Analysis = { cube: "eingang", chart: "line", title: "Titel", description: "Text", query: q({ ...crossBase, ...extra }) };
    const mdx = analysisToMdx(a);
    const back = analysisFromMdx(mdx);
    const written = Object.keys(extra).filter((k) => !(k in crossBase) && k !== "filters");
    if (!written.every((k) => mdx.includes(`"${k}":`))) why = "Schlüssel fehlt im spec";
    else if (back === null) why = "wird nicht gelesen";
    else if (!same(back.query, a.query)) why = "andere Abfrage nach dem Lesen";
    else if (back.chart !== "line" || back.title !== "Titel" || back.description !== "Text") why = "Darstellung nach dem Lesen anders";
    else if (analysisToMdx(back) !== mdx) why = "zweites Speichern ergibt anderen Text";
    else if (analysisError(a) !== null) why = analysisError(a) ?? "";
    else if (queryCubeErrors(mdx) !== null) why = queryCubeErrors(mdx) ?? "";
    else if (/<QueryCube[^>]*>[^]*</.test(mdx.slice(1))) why = "mehr als ein Tag";
    else if (!same(run("eingang", back.query).columnMeta, run("eingang", a.query).columnMeta)) why = "anderes Ergebnis nach dem Lesen";
  } catch (e) {
    why = `wirft: ${String(e)}`;
  }
  check(`neuer Schlüssel „${name}“: speichern → lesen → ausführen`, why === "", why);
}
check(
  "Standardwerte der neuen Schlüssel werden nicht gespeichert",
  querySpec({ ...q({ measures: ["eingang"] }), pages: [], rowFilters: [], calcs: [], calculated: [], sort: undefined, top: undefined, showEmpty: undefined, totalRow: undefined, totalColumn: undefined }) === `{"measures":["eingang"]}`,
);

const legacy = `<QueryCube cube="eingang" query="SELECT {Measures.eingang, Measures.geschlossen} ON COLUMNS, {[Zeit].Members} ON ROWS FROM [eingang]" chart="line" title="Alt" />`;
const old = analysisFromMdx(legacy);
check("Report des ersten Baukastens (MDX-Query) wird gelesen", old !== null && old.query.rows[0] === "Zeit" && old.query.measures.length === 2 && old.chart === "line");
check("handgeschriebener Report wird nicht als Auswertung gelesen", analysisFromMdx(`# Titel\n\n${legacy}`) === null);
check("Publish-Guard weist kaputtes spec ab", queryCubeErrors(`<QueryCube cube="tickets" spec='{"measures":["kaese"]}' />`) !== null);
check("Publish-Guard weist ungültiges JSON ab", queryCubeErrors(`<QueryCube cube="tickets" spec='{measures' />`) !== null);

console.log("\nDarstellung: Diagrammarten und Seitenfilter-Zeile");
{
  // The kinds are stored in reports: the old ones must keep their names.
  const stored = ["table", "bar", "hbar", "stacked", "line", "area", "pie", "kpi"];
  check("alte Diagrammarten bleiben gültig", stored.every((k) => isChartKind(k)) && chartKindOf("stacked") === "stacked" && chartKindOf("off") === "table" && chartKindOf("auto", 9) === "line");
  check("neue Diagrammarten: scatter, timeline, gauge, radar", ["scatter", "timeline", "gauge", "radar"].every((k) => isChartKind(k) && chartKindOf(k) === k));
  const labels = CHART_KINDS.map((k) => CHART_LABEL[k]);
  check("jede Diagrammart hat einen eigenen Namen", labels.every(Boolean) && new Set(labels).size === CHART_KINDS.length, labels.join(", "));

  const stock = getCube("tickets")!;
  check("Seitenfilter-Zeile: ohne Seitenfilter und Filter keine Zeile", pageFilterLine(stock, q({ measures: ["offene"], rows: ["Queue"] })) === undefined);
  const paged = pageFilterLine(stock, q({ measures: ["offene"], rows: ["Queue"], pages: ["Team", "Queue", "Alter"], filters: [{ dim: "Team", members: ["basic"] }, { dim: "Alter", members: ["unter24h", "ueber7d"] }] }));
  check("Seitenfilter-Zeile: Namen aus dem Cube, „alle“ ohne Auswahl, Reihenfolge der Seitenfilter", paged === "Team: Team Basic · Queue: alle · Alter: < 24 h, > 7 Tage", paged ?? "");
  // a report stored before `pages` existed: its filters outside the rows and columns are its page filters
  const oldStyle = pageFilterLine(stock, q({ measures: ["offene"], rows: ["Queue"], columns: ["Alter"], filters: [{ dim: "Queue", members: ["VPS"] }, { dim: "Alter", members: ["2-7d"] }, { dim: "Prioritaet", members: ["Kritisch", "Hoch"] }] }));
  check("Seitenfilter-Zeile: alter Report zeigt nur Filter außerhalb von Zeilen und Spalten", oldStyle === "Priorität: Kritisch, Hoch", oldStyle ?? "");
  const many = pageFilterLine(stock, q({ measures: ["offene"], pages: ["Queue"], filters: [{ dim: "Queue", members: ["a", "b", "c", "d", "e"] }] }));
  check("Seitenfilter-Zeile: viele Werte werden gezählt statt aufgelistet", many === "Queue: a, b, c und 2 weitere", many ?? "");
  check("Seitenfilter-Zeile: unbekannte Dimension wirft nicht", pageFilterLine(stock, { ...q({ measures: ["offene"] }), pages: ["Kaese"] }) === undefined);
}

console.log("\nZuordnung einer eigenen Quelle");
{
  const rows = [
    { datum: "01.10.2026", queue: "Hotline", agent: "A. Muster", anrufe: "10", wartezeit: "30,5", team: "basic" },
    { datum: "01.10.2026", queue: "Technik", agent: "B. Beispiel", anrufe: "4", wartezeit: "90", team: "technical" },
    { datum: "08.10.2026", queue: "Hotline", agent: "A. Muster", anrufe: "6", wartezeit: "60,5", team: "basic" },
  ];
  const columns = suggestMapping(Object.keys(rows[0]), rows);
  const role = (c: string) => columns.find((m) => m.column === c)?.role;
  check("Vorschlag: Datum, Team und Dimension erkannt", role("datum") === "date" && role("team") === "team" && role("queue") === "dimension");
  check("Vorschlag: Personenspalte als personenbezogen markiert", columns.find((m) => m.column === "agent")?.personal === true);
  const def = cubeDefinitionSchema.parse({
    id: "telefonie",
    label: "Telefonie",
    source: "x",
    columns: columns.map((m) => (m.column === "anrufe" || m.column === "wartezeit" ? { ...m, role: "measure", key: m.column, label: m.column, aggregate: m.column === "anrufe" ? "sum" : "avg", bookedBy: "datum" } : m)),
    calculated: [],
  });
  check("Zuordnung ist gültig", definitionError(def, Object.keys(rows[0])) === null, definitionError(def, Object.keys(rows[0])) ?? "");
  const cube = cubeFromDefinition(def);
  check("Personenspalte macht den Cube personenbezogen", cube.perPerson === true);
  const basic = executeQuery(cube, factsFromRows(def, rows, ["basic"]), q({ measures: ["anrufe", "wartezeit"], rows: ["Zeit"] }));
  check("Team-Spalte: Team Basic sieht nur seine Zeilen", basic.totals[0] === 16, String(basic.totals[0]));
  check("Dezimalkomma und Durchschnitt", basic.totals[1] === 45.5, String(basic.totals[1]));
  check("Datum TT.MM.JJJJ wird zu Kalenderwochen", basic.rows.map((r) => r.label).join(",") === "KW 40,KW 41", basic.rows.map((r) => r.label).join(","));
  const all = executeQuery(cube, factsFromRows(def, rows), q({ measures: ["anrufe"], rows: ["Team"] }));
  const split = all.rows.map((r) => r.label + "=" + r.values[0]).join(",");
  check("Team ist eine Dimension: ohne Einschränkung alle Teams, aufgeteilt", split === "basic=16,technical=4", split);
  const filtered = executeQuery(cube, factsFromRows(def, rows), q({ measures: ["anrufe"], filters: [{ dim: "Team", members: ["technical"] }] }));
  check("Filter auf die Dimension Team", filtered.totals[0] === 4);
  check("fehlendes Buchungsdatum wird gemeldet", definitionError({ ...def, columns: def.columns.map((m) => (m.column === "anrufe" ? { ...m, bookedBy: undefined } : m)) }) !== null);
}

console.log("\nFelder mit demselben Dimensionsnamen: eine Dimension mit Stufen");
{
  const rows = [
    { firstname: "Mary", lastname: "Brown", needs: "Breakfast", paid: "true", price: "805" },
    { firstname: "James", lastname: "Brown", needs: "Lunch", paid: "false", price: "200" },
  ];
  const def = cubeDefinitionSchema.parse({
    id: "bookings",
    label: "Bookings",
    source: "x",
    rowCount: { key: "anzahl", label: "Anzahl" },
    columns: [
      { column: "firstname", role: "dimension", key: "firstname", label: "Firstname", group: "Person" },
      { column: "lastname", role: "dimension", key: "lastname", label: "Lastname", group: "Person" },
      { column: "needs", role: "dimension", key: "needs", label: "Additional Needs", group: "Additional Needs" },
      { column: "paid", role: "dimension", key: "paid", label: "Paid", group: "Deposit" },
      { column: "price", role: "measure", key: "price", label: "Total Price", aggregate: "sum" },
    ],
    calculated: [],
  });
  check("Zuordnung ist gültig", definitionError(def, Object.keys(rows[0])) === null, definitionError(def, Object.keys(rows[0])) ?? "");
  const cube = cubeFromDefinition(def);
  const dim = (k: string) => cube.dimensions.find((d) => d.key === k);
  const levels = (k: string) => (dim(k)?.levels ?? []).map((l) => `${l.key}=${l.label}`).join(",");
  check("zwei Felder „Person“: das erste trägt beide Stufen", levels("firstname") === "firstname=Firstname,lastname=Lastname", levels("firstname"));
  check("die zweite Stufe trägt keine eigene Liste", dim("lastname")?.levels === undefined && dim("lastname")?.group === "Person");
  check("ein Feld, Dimensionsname = eigener Name: einfache Dimension", dim("needs")?.levels === undefined);
  check("ein Feld mit anderem Dimensionsnamen: Dimension mit einer Stufe", levels("paid") === "paid=Paid" && dim("paid")?.group === "Deposit", levels("paid"));
  const byLast = executeQuery(cube, factsFromRows(def, rows), q({ measures: ["price"], rows: ["lastname"] }));
  check("jede Stufe bleibt für sich abfragbar", byLast.rows.map((r) => r.label + "=" + r.values[0]).join(",") === "Brown=1005", byLast.rows.map((r) => r.label + "=" + r.values[0]).join(","));

  // The numbers of a dimension with levels: every level, both levels together and a
  // level filtered by the other one must add up to the same total of the facts.
  const more = [...rows, { firstname: "Mary", lastname: "Smith", needs: "Breakfast", paid: "true", price: "410" }, { firstname: "Anna", lastname: "Smith", needs: "", paid: "false", price: "95" }];
  const facts = factsFromRows(def, more);
  const cells = (r: { rows: { label: string; values: (number | null)[] }[] }) => r.rows.map((x) => x.label + "=" + x.values.join("/")).join(",");
  const total = executeQuery(cube, facts, q({ measures: ["price", "anzahl"] }));
  check("Gesamt ohne Dimension", total.totals.join("/") === "1510/4", total.totals.join("/"));
  const first = executeQuery(cube, facts, q({ measures: ["price", "anzahl"], rows: ["firstname"] }));
  check("Stufe Firstname: Zeilen", cells(first) === "Mary=1215/2,James=200/1,Anna=95/1", cells(first));
  check("Stufe Firstname: Summe = Gesamt", first.totals.join("/") === "1510/4", first.totals.join("/"));
  const last = executeQuery(cube, facts, q({ measures: ["price", "anzahl"], rows: ["lastname"] }));
  check("Stufe Lastname: Zeilen", cells(last) === "Brown=1005/2,Smith=505/2", cells(last));
  check("Stufe Lastname: Summe = Gesamt", last.totals.join("/") === "1510/4", last.totals.join("/"));
  const both = executeQuery(cube, facts, q({ measures: ["price", "anzahl"], rows: ["lastname", "firstname"] }));
  check("beide Stufen auf den Zeilen: jede Person einmal", cells(both) === "Brown · Mary=805/1,Brown · James=200/1,Smith · Mary=410/1,Smith · Anna=95/1", cells(both));
  check("beide Stufen: Summe = Gesamt", both.totals.join("/") === "1510/4", both.totals.join("/"));
  const swapped = executeQuery(cube, facts, q({ measures: ["price"], rows: ["firstname", "lastname"] }));
  check("Reihenfolge der Stufen ändert die Summe nicht", swapped.totals.join("/") === "1510" && swapped.rows.length === 4, swapped.totals.join("/"));
  const filtered = executeQuery(cube, facts, q({ measures: ["price", "anzahl"], rows: ["firstname"], filters: [{ dim: "lastname", members: ["Smith"] }] }));
  check("Stufe Firstname, gefiltert auf Lastname = Smith", cells(filtered) === "Mary=410/1,Anna=95/1" && filtered.totals.join("/") === "505/2", cells(filtered) + " Σ " + filtered.totals.join("/"));
  const cross = executeQuery(cube, facts, q({ measures: ["price"], rows: ["lastname"], columns: ["firstname"], totalColumn: true }));
  const crossSum = cross.rows.map((r) => r.label + "=" + (r.total ?? []).join("/")).join(",");
  check("eine Stufe auf den Zeilen, die andere auf den Spalten", crossSum === "Brown=1005,Smith=505", crossSum);
  // the model of the editor treats a level like any dimension: one tile, one selection
  const moved = moveDimension(EMPTY_QUERY, "firstname", "list", "rows");
  check("Stufe auf die Zeilen legen", !isRefusal(moved) && moved.rows.join(",") === "firstname" && moved.filters.length === 0);
  const withSel = !isRefusal(moved) ? setMembers(moved, "lastname", ["Brown"]) : moved;
  const second = !isRefusal(withSel) ? moveDimension(withSel, "lastname", "list", "rows") : withSel;
  check("zweite Stufe mit Auswahl dazu: Auswahl bleibt bei ihrer Stufe", !isRefusal(second) && second.rows.join(",") === "firstname,lastname" && JSON.stringify(second.filters) === JSON.stringify([{ dim: "lastname", members: ["Brown"] }]), JSON.stringify(second));
  // a selection made before the level had a tile is a page filter: it stays one when the level also goes on the rows
  check("die Auswahl vor dem Kärtchen ist ein Seitenfilter und bleibt einer", !isRefusal(second) && (second.pages ?? []).join(",") === "lastname");
  const offRows = !isRefusal(second) ? moveDimension(second, "lastname", "rows", "list") : second;
  check("Stufe von den Zeilen nehmen: Seitenfilter und Auswahl bleiben, die andere Stufe auch", !isRefusal(offRows) && offRows.rows.join(",") === "firstname" && (offRows.pages ?? []).join(",") === "lastname" && offRows.filters.length === 1, JSON.stringify(offRows));
  const gone = !isRefusal(offRows) ? moveDimension(offRows, "lastname", "pages", "list") : offRows;
  check("letztes Kärtchen der Stufe entfernen: ihre Auswahl geht mit", !isRefusal(gone) && gone.rows.join(",") === "firstname" && gone.filters.length === 0 && !gone.pages, JSON.stringify(gone));

  // In a zone a dimension with levels is ONE tile that stands for all its levels there:
  // it moves completely or not at all, and never ends up between the levels of another tile.
  const show = (x: CubeQuery | { refused: string }) => (isRefusal(x) ? "refused" : `rows=${x.rows.join(",")} cols=${x.columns.join(",")} pages=${(x.pages ?? []).join(",")}`);
  const two = { ...EMPTY_QUERY, rows: ["firstname", "lastname"] };
  check("Kärtchen mit einer Stufe verhält sich wie eine Dimension", show(moveDimensions({ ...EMPTY_QUERY, rows: ["firstname"] }, ["firstname"], "rows", "columns")) === "rows= cols=firstname pages=");
  check("Kärtchen mit zwei Stufen: in die Spalten wird abgelehnt", isRefusal(moveDimensions(two, ["firstname", "lastname"], "rows", "columns")));
  check("Kärtchen mit zwei Stufen: in die Seitenfilter, Reihenfolge bleibt", show(moveDimensions(two, ["firstname", "lastname"], "rows", "pages")) === "rows= cols= pages=firstname,lastname");
  check("Kärtchen mit zwei Stufen: entfernen nimmt beide", show(moveDimensions(two, ["firstname", "lastname"], "rows", "list")) === "rows= cols= pages=");
  const pagesTwo = { ...EMPTY_QUERY, rows: ["needs"], pages: ["firstname", "lastname"] };
  check("zwei Stufen auf die Zeilen, wenn dort nur Platz für eine ist: nichts ändert sich", isRefusal(moveDimensions(pagesTwo, ["firstname", "lastname"], "pages", "rows")));
  const three = { ...EMPTY_QUERY, pages: ["firstname", "lastname", "needs"] };
  check("Block nach hinten: landet hinter dem Ziel", show(moveDimensions(three, ["firstname", "lastname"], "pages", "pages", "needs")) === "rows= cols= pages=needs,firstname,lastname");
  const threeBack = { ...EMPTY_QUERY, pages: ["needs", "firstname", "lastname"] };
  check("Block nach vorn: landet vor dem Ziel", show(moveDimensions(threeBack, ["firstname", "lastname"], "pages", "pages", "needs")) === "rows= cols= pages=firstname,lastname,needs");
  check("Block auf sich selbst: keine Änderung", moveDimensions(three, ["firstname", "lastname"], "pages", "pages", "lastname") === three);
  check("Block ohne Ziel: ans Ende", show(moveDimensions(three, ["firstname", "lastname"], "pages", "pages")) === "rows= cols= pages=needs,firstname,lastname");
  // a single tile dropped on a tile with two levels never lands between them
  const tile = ["firstname", "lastname"];
  const t1 = dropTarget(threeBack.pages, ["needs"], "pages", "pages", tile);
  check("einzelnes Kärtchen von vorn auf den Block: dahinter", show(moveDimension(threeBack, "needs", "pages", "pages", t1)) === "rows= cols= pages=firstname,lastname,needs", t1);
  const t2 = dropTarget(three.pages, ["needs"], "pages", "pages", tile);
  check("einzelnes Kärtchen von hinten auf den Block: davor", show(moveDimension(three, "needs", "pages", "pages", t2)) === "rows= cols= pages=needs,firstname,lastname", t2);
  const fromRows = { ...EMPTY_QUERY, rows: ["needs"], pages: ["firstname", "lastname"] };
  const t3 = dropTarget(fromRows.pages, ["needs"], "rows", "pages", tile);
  check("Kärtchen aus einer anderen Zone auf den Block: davor", show(moveDimension(fromRows, "needs", "rows", "pages", t3)) === "rows= cols= pages=needs,firstname,lastname", t3);
}

console.log("\nSpeichern einer Zuordnung: leere Namen");
{
  const base = { id: "t", label: "T", source: "x", rowCount: { key: "anzahl", label: "Anzahl" }, calculated: [] as unknown[] };
  const issueText = (raw: unknown): string | null => {
    const body = cleanDefinitionInput(raw);
    const parsed = cubeDefinitionSchema.safeParse(body);
    return parsed.success ? null : definitionIssueText(parsed.error.issues[0], body);
  };
  check("nicht zugeordnete Spalte mit leerem Namen wird gespeichert", issueText({ ...base, columns: [{ column: "bookingdates", role: "ignore", label: "", key: "" }] }) === null);
  const mapped = issueText({ ...base, columns: [{ column: "a", role: "ignore" }, { column: "totalprice", role: "measure", key: "totalprice", label: " " }] });
  check("zugeordnete Spalte ohne Namen: Meldung nennt die Spalte", mapped === "Der Name für die Spalte „totalprice“ fehlt.", mapped ?? "");
  const calc = issueText({ ...base, columns: [], calculated: [{ key: "calc_a", label: "A", formula: "anzahl*2" }, { key: "calc_b", label: "", formula: "anzahl*2" }] });
  check("berechnete Kennzahl ohne Namen: Meldung nennt sie", calc === "Der Name der berechneten Kennzahl Nr. 2 fehlt.", calc ?? "");
  const cubeName = issueText({ ...base, label: "", columns: [] });
  check("Cube ohne Namen", cubeName === "Der Name des Cubes fehlt.", cubeName ?? "");
  const counter = issueText({ ...base, rowCount: { key: "anzahl", label: "" }, columns: [] });
  check("Zeilenzähler ohne Namen", counter === "Der Name des Zeilenzählers fehlt.", counter ?? "");
  const badKey = issueText({ ...base, columns: [{ column: "preis", role: "measure", key: "pr eis", label: "Preis" }] });
  check("anderer Fehler einer Spalte nennt die Spalte", badKey?.startsWith("Spalte „preis“: ") === true, badKey ?? "");
}

console.log(failed ? `\n${failed} CHECK(S) FEHLGESCHLAGEN` : "\nALLE BUILDER-CHECKS OK");
process.exit(failed ? 1 : 0);
