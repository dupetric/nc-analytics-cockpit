import { resultCsv } from "../src/components/report/builder/csv";
import { executeQuery, type CubeResult } from "../src/lib/cube/engine";
import { cubeQuerySchema, pageFilterLine, type CubeQuery } from "../src/lib/cube/query";
import { cubeField, type CubeDef, type CubeFact } from "../src/lib/cube/schema";
import { cubeTable, TOTAL_LABEL, type CubeTableLayout, type TableHeadCell } from "../src/lib/cube/table";

/**
 * `npm run table:check` – the result table: how the fields on the axes are named
 * and how the grid is laid out (header rows, spans, row headers, totals), for
 * every combination of row dimensions, column dimension, measures and totals.
 */

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) console.log(`ok    ${name}`);
  else {
    failed++;
    console.error(`FEHLER ${name}${detail ? ` – ${detail}` : ""}`);
  }
}

// A cube with every kind of field: plain dimensions, a dimension with several
// levels (Person), a dimension with exactly one level (Deposit Paid) and the
// time levels. Two queues share one label, to tell keys from labels.
const cube: CubeDef = {
  id: "buchungen",
  label: "Buchungen",
  description: "",
  dimensions: [
    { key: "Queue", label: "Queue", group: "Ticket", memberLabels: { q1: "Support", q2: "Support", q3: "Abrechnung" } },
    { key: "Prioritaet", label: "Priorität", group: "Ticket", members: ["Hoch", "Normal"] },
    { key: "firstname", label: "Firstname", group: "Person", levels: [{ key: "firstname", label: "Firstname" }, { key: "lastname", label: "Lastname" }] },
    { key: "lastname", label: "Lastname", group: "Person" },
    { key: "depositpaid", label: "Depositpaid", group: "Deposit Paid", levels: [{ key: "depositpaid", label: "Depositpaid" }] },
    { key: "Jahr", label: "Jahr", group: "Zeit", kind: "time", levels: [{ key: "Jahr", label: "Jahr" }, { key: "Monat", label: "Monat" }] },
    { key: "Monat", label: "Monat", group: "Zeit", kind: "time" },
  ],
  measures: [
    { key: "totalprice", label: "Totalprice", aggregate: "sum" },
    { key: "anzahl", label: "Buchungen", aggregate: "sum" },
    { key: "schnitt", label: "Preis je Buchung", calculated: "totalprice / anzahl", unit: "€", decimals: 1 },
  ],
};

const bookings: [queue: string, prio: string, first: string, last: string, deposit: string, year: string, month: string, price: number][] = [
  ["q1", "Hoch", "Mary", "Brown", "true", "2026", "2026-11", 805],
  ["q1", "Normal", "Mary", "Jones", "false", "2026", "2026-12", 120],
  ["q2", "Hoch", "Sally", "Brown", "true", "2026", "2026-12", 300],
  ["q2", "Normal", "Sally", "Brown", "false", "2025", "2025-12", 80],
  ["q3", "Normal", "Jim", "Smith", "false", "2026", "2026-11", 50],
  ["q3", "Hoch", "Jim", "Smith", "true", "2026", "2026-12", 440],
];
const facts: CubeFact[] = bookings.flatMap(([Queue, Prioritaet, firstname, lastname, depositpaid, Jahr, Monat, price]) => {
  const dims = { Queue, Prioritaet, firstname, lastname, depositpaid, Jahr, Monat };
  return [
    { dims, measure: "totalprice", value: price },
    { dims, measure: "anzahl", value: 1 },
  ];
});

const q = (input: Partial<CubeQuery> & Pick<CubeQuery, "measures">): CubeQuery => cubeQuerySchema.parse(input);
const run = (input: Partial<CubeQuery> & Pick<CubeQuery, "measures">): CubeResult => executeQuery(cube, facts, q(input));
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** A cell placed in the grid: `r`/`c` is its top left corner. */
type Placed<T> = { cell: T; r: number; c: number };

/**
 * Lays rows of cells out like a browser does (a cell takes the next free column,
 * a row span blocks the columns below) and says what is wrong with the grid:
 * a cell that leaves it, two cells on one place, or a place without a cell.
 */
function place<T extends { colSpan: number; rowSpan: number }>(rows: T[][], width: number): { placed: Placed<T>[]; error?: string } {
  const taken = rows.map(() => Array.from({ length: width }, () => false));
  const placed: Placed<T>[] = [];
  for (const [r, cells] of rows.entries()) {
    let c = 0;
    for (const cell of cells) {
      while (c < width && taken[r][c]) c++;
      for (let dr = 0; dr < cell.rowSpan; dr++) {
        for (let dc = 0; dc < cell.colSpan; dc++) {
          if (r + dr >= rows.length || c + dc >= width) return { placed, error: `Zelle ragt aus dem Raster (Zeile ${r}, Spalte ${c})` };
          if (taken[r + dr][c + dc]) return { placed, error: `Zellen überlappen (Zeile ${r + dr}, Spalte ${c + dc})` };
          taken[r + dr][c + dc] = true;
        }
      }
      placed.push({ cell, r, c });
      c += cell.colSpan;
    }
  }
  const hole = taken.findIndex((row) => row.includes(false));
  return hole >= 0 ? { placed, error: `Lücke in Zeile ${hole}, Spalte ${taken[hole].indexOf(false)}` } : { placed };
}

/** What is wrong with a layout as a grid, or null: header, body and total row are complete rectangles of the same width. */
function gridError(t: CubeTableLayout): string | null {
  const width = t.rowHeads + t.leaves.length;
  if (t.rowHeadLabels.length !== t.rowHeads) return "rowHeadLabels passt nicht zu rowHeads";
  const head = place(t.head, width);
  if (head.error) return `Kopf: ${head.error}`;
  const body = place(
    t.body.map((row) => [...row.heads.filter((h) => h.span > 0).map((h) => ({ colSpan: 1, rowSpan: h.span })), ...row.cells.map(() => ({ colSpan: 1, rowSpan: 1 }))]),
    width,
  );
  if (body.error) return `Zeilen: ${body.error}`;
  if (t.body.some((row) => row.cells.length !== t.leaves.length || row.heads.length !== t.rowHeads)) return "Zeile mit falscher Zellenzahl";
  if (t.foot && t.foot.cells.length !== t.leaves.length) return "Summenzeile mit falscher Zellenzahl";
  return null;
}

/** The header texts above every leaf column, top to bottom (row header columns left out). */
function above(t: CubeTableLayout): string[][] {
  const width = t.rowHeads + t.leaves.length;
  const { placed } = place(t.head, width);
  return t.leaves.map((_, i) => {
    const col = t.rowHeads + i;
    return placed
      .filter((p) => p.c <= col && col < p.c + p.cell.colSpan)
      .sort((a, b) => a.r - b.r)
      .map((p) => p.cell.text);
  });
}

const kinds = (row: TableHeadCell[]) => row.map((c) => c.kind).join(",");

// ── 1. Names of the fields ───────────────────────────────────────────────────
console.log("Beschriftung der Felder (cubeField)");
check("Dimension ohne Stufen: ihr Name", same(cubeField(cube, "Queue"), { key: "Queue", label: "Queue", dimension: "Queue" }));
check("Stufe einer Dimension mit mehreren Stufen: der Name der Stufe", same(cubeField(cube, "lastname"), { key: "lastname", label: "Lastname", dimension: "Person" }));
check("einzige Stufe einer Dimension: ebenfalls der Name der Stufe, nicht der Dimension", same(cubeField(cube, "depositpaid"), { key: "depositpaid", label: "Depositpaid", dimension: "Deposit Paid" }));
check("Zeitstufe: Name der Stufe, Dimension „Zeit“", same(cubeField(cube, "Monat"), { key: "Monat", label: "Monat", dimension: "Zeit" }));
check("unbekanntes Feld: undefined", cubeField(cube, "gibtsnicht") === undefined);
check("keine Ausnahme: jedes Feld heißt wie sein eigenes Label", cube.dimensions.every((d) => cubeField(cube, d.key)?.label === d.label));
{
  // every field under ONE name, wherever it stands: on the rows, across the columns, as a page filter, in the export
  const bad: string[] = [];
  for (const d of cube.dimensions) {
    const onRows = run({ measures: ["totalprice"], rows: [d.key] });
    const across = run({ measures: ["totalprice"], columns: [d.key] });
    const names = {
      Zeilenkopf: cubeTable(onRows).head[0][0].text,
      Spaltenkopf: cubeTable(across).head[0].find((c) => c.kind === "columnField")?.text,
      "CSV-Zeilenkopf": resultCsv(onRows).split(";")[0],
      "CSV-Spaltenkopf": resultCsv(across).split("\r\n")[0].split(";")[1]?.split(": ")[0],
      "Seitenfilter-Zeile": pageFilterLine(cube, q({ measures: ["totalprice"], pages: [d.key] }))?.split(": ")[0],
    };
    for (const [where, name] of Object.entries(names)) if (name !== d.label) bad.push(`${d.key}, ${where}: „${name}“ statt „${d.label}“`);
  }
  check("jedes Feld heißt überall gleich: Zeilenkopf, Spaltenkopf, Seitenfilter-Zeile, CSV", bad.length === 0, bad.join(" | "));
}

// ── 2. The report this was built for: one row dimension, one column dimension, one measure ──
console.log("\nKreuztabelle mit einer Kennzahl (Firstname × Depositpaid)");
{
  const r = run({ measures: ["totalprice"], rows: ["firstname"], columns: ["depositpaid"], filters: [{ dim: "firstname", members: ["Mary"] }, { dim: "lastname", members: ["Brown"] }, { dim: "depositpaid", members: ["true"] }], pages: ["lastname"] });
  const t = cubeTable(r);
  check("Ergebnis nennt die Felder der Achsen: die Stufe, dazu ihre Dimension", same(r.rowFields.map((f) => [f.label, f.dimension]), [["Firstname", "Person"]]) && r.columnField?.label === "Depositpaid" && r.columnField.dimension === "Deposit Paid" && r.columnField.key === "depositpaid");
  check("drei Kopfzeilen: Beschriftung, Elemente, Kennzahlen", t.head.length === 3 && kinds(t.head[0]) === "rowField,columnField" && kinds(t.head[1]) === "member" && kinds(t.head[2]) === "measure");
  check("die Spalten sind beschriftet: mit der ausgewählten Stufe, nicht mit dem Namen der Dimension", t.head[0][1].text === "Depositpaid" && t.head[0][1].colSpan === 1, JSON.stringify(t.head[0][1]));
  check("über der Spalte steht: Depositpaid, true, Totalprice", same(above(t), [["Depositpaid", "true", "Totalprice"]]), JSON.stringify(above(t)));
  check("die Beschriftung der Zeilendimension überspannt alle Kopfzeilen", t.head[0][0].text === "Firstname" && t.head[0][0].rowSpan === 3);
  check("Tooltip der Kopfzellen nennt Dimension und Stufe", t.head[0][0].hint === "Person · Firstname" && t.head[0][1].hint === "Deposit Paid · Depositpaid");
  check("Zeile: Mary, 805", same(t.body.map((b) => [b.heads.map((h) => h.text), b.cells]), [[["Mary"], [805]]]));
  check("eine einzelne Zeile hat keine Summenzeile", t.foot === undefined);
  check("Raster ist vollständig", gridError(t) === null, gridError(t) ?? "");
  check("Seitenfilter-Zeile nennt das Feld wie die Tabelle", pageFilterLine(cube, q({ measures: ["totalprice"], rows: ["firstname"], pages: ["lastname", "depositpaid"], filters: [{ dim: "lastname", members: ["Brown"] }] })) === "Lastname: Brown · Depositpaid: alle");
}

// ── 3. Without a column dimension ────────────────────────────────────────────
console.log("\nOhne Spaltendimension");
{
  const t = cubeTable(run({ measures: ["totalprice", "anzahl"], rows: ["Prioritaet"] }));
  check("eine Kopfzeile: Feld, dann die Kennzahlen", t.head.length === 1 && kinds(t.head[0]) === "rowField,measure,measure" && same(t.head[0].map((c) => c.text), ["Priorität", "Totalprice", "Buchungen"]));
  check("Zeilen in der Reihenfolge der Dimension", same(t.body.map((b) => b.heads[0].text), ["Hoch", "Normal"]));
  check("Summenzeile mit den Summen", t.foot?.text === TOTAL_LABEL && same(t.foot.cells, [1795, 6]), JSON.stringify(t.foot));
  check("ausgeschaltete Summenzeile fehlt", cubeTable(run({ measures: ["totalprice"], rows: ["Prioritaet"], totalRow: false })).foot === undefined);

  const none = cubeTable(run({ measures: ["totalprice", "schnitt"] }));
  check("ohne Zeilendimension: leere Ecke, eine Zeile „Total“", kinds(none.head[0]) === "corner,measure,measure" && same(none.body.map((b) => b.heads.map((h) => [h.text, h.member])), [[[TOTAL_LABEL, undefined]]]) && none.foot === undefined);
  check("ohne Zeilendimension: Werte der Kennzahlen", same(none.body[0].cells, [1795, 299.2]), JSON.stringify(none.body[0].cells));
}

// ── 4. Two row dimensions: the outer member covers its rows ───────────────────
console.log("\nZwei Zeilendimensionen");
{
  const r = run({ measures: ["totalprice"], rows: ["firstname", "lastname"] });
  const t = cubeTable(r);
  check("zwei Zeilenkopf-Spalten mit den Namen der Stufen", t.rowHeads === 2 && same(t.rowHeadLabels, ["Firstname", "Lastname"]));
  check("das äußere Element steht einmal für seine Zeilen", same(t.body.map((b) => [b.heads[0].text, b.heads[0].span, b.heads[1].text, b.heads[1].span]), [["Mary", 2, "Brown", 1], ["Mary", 0, "Jones", 1], ["Sally", 1, "Brown", 1], ["Jim", 1, "Smith", 1]]), JSON.stringify(t.body.map((b) => b.heads)));
  check("Raster ist vollständig", gridError(t) === null, gridError(t) ?? "");

  // q1 and q2 are both called "Support": two members, two cells
  const byKey = cubeTable(run({ measures: ["anzahl"], rows: ["Queue", "Prioritaet"] }));
  check("gleiches Label, verschiedene Elemente: nicht zusammengefasst", same(byKey.body.map((b) => [b.heads[0].member, b.heads[0].span]), [["q1", 2], ["q1", 0], ["q2", 2], ["q2", 0], ["q3", 2], ["q3", 0]]), JSON.stringify(byKey.body.map((b) => b.heads[0])));

  // sorted by value the groups fall apart: every run is a cell of its own
  const sorted = cubeTable(run({ measures: ["totalprice"], rows: ["firstname", "lastname"], sort: { by: "totalprice", dir: "desc" } }));
  check("nach Wert sortiert: jede zusammenhängende Gruppe für sich", gridError(sorted) === null && sorted.body.reduce((n, b) => n + b.heads[0].span, 0) === sorted.body.length, JSON.stringify(sorted.body.map((b) => b.heads[0])));
}

// ── 5. Cross table with several measures, a calc column and the total column ──
console.log("\nKreuztabelle mit mehreren Kennzahlen und Summenspalte");
{
  const r = run({ measures: ["totalprice", "anzahl"], rows: ["Queue"], columns: ["Prioritaet"], calcs: [{ of: "totalprice", fn: "pctOfTotal" }], totalColumn: true });
  const t = cubeTable(r);
  check("Kopfzeile 1: Feld, Beschriftung über allen Elementen, Total", kinds(t.head[0]) === "rowField,columnField,total" && t.head[0][1].text === "Priorität" && t.head[0][1].colSpan === 6 && t.head[0][2].colSpan === 2 && t.head[0][2].rowSpan === 2, JSON.stringify(t.head[0]));
  check("Kopfzeile 2: jedes Element über seinen Spalten", same(t.head[1].map((c) => [c.text, c.colSpan]), [["Hoch", 3], ["Normal", 3]]));
  check(
    "über jeder Spalte: Dimension, Element, Kennzahl",
    same(above(t), [
      ["Priorität", "Hoch", "Totalprice"],
      ["Priorität", "Hoch", "Totalprice %"],
      ["Priorität", "Hoch", "Buchungen"],
      ["Priorität", "Normal", "Totalprice"],
      ["Priorität", "Normal", "Totalprice %"],
      ["Priorität", "Normal", "Buchungen"],
      [TOTAL_LABEL, "Totalprice"],
      [TOTAL_LABEL, "Buchungen"],
    ]),
    JSON.stringify(above(t)),
  );
  check("Summenspalte: eine Zelle je Kennzahl, ohne die abgeleitete Spalte", same(t.leaves.filter((l) => l.kind === "total").map((l) => [r.columnMeta[l.column].measure, l.index, l.starts]), [["totalprice", 0, true], ["anzahl", 1, false]]));
  check("Zeile: Werte je Element, dann die Zeilensumme", same(t.body[0].cells, [805, 52.1, 1, 120, 48, 1, 925, 2]), JSON.stringify(t.body[0].cells));
  check("Summenzeile: Spaltensummen, dann die Gesamtsumme", same(t.foot?.cells, [1545, 100, 3, 250, 100, 3, 1795, 6]), JSON.stringify(t.foot?.cells));
  check("Raster ist vollständig", gridError(t) === null, gridError(t) ?? "");
}

// ── 6. Every combination is a complete grid ───────────────────────────────────
console.log("\nAlle Kombinationen");
{
  const rowsOf: string[][] = [[], ["Queue"], ["firstname", "lastname"], ["Jahr", "Monat"]];
  const columnsOf: string[][] = [[], ["depositpaid"], ["Prioritaet"], ["Monat"]];
  const measuresOf: string[][] = [["totalprice"], ["totalprice", "anzahl", "schnitt"]];
  let count = 0;
  const bad: string[] = [];
  for (const rows of rowsOf) {
    for (const columns of columnsOf) {
      if (columns.some((c) => rows.includes(c))) continue;
      for (const measures of measuresOf) {
        for (const calcs of [undefined, [{ of: "totalprice", fn: "cumulative" as const }]]) {
          for (const totalColumn of [undefined, true as const]) {
            for (const totalRow of [undefined, false as const]) {
              count++;
              const name = JSON.stringify({ rows, columns, measures, calcs: !!calcs, totalColumn, totalRow });
              const r = run({ measures, rows, columns, ...(calcs ? { calcs } : {}), ...(totalColumn ? { totalColumn } : {}), ...(totalRow === false ? { totalRow } : {}) });
              const t = cubeTable(r);
              const error = gridError(t);
              if (error) bad.push(`${name}: ${error}`);
              // the header names every axis field, and a member never stands without its dimension
              const head = t.head.flat();
              if (!same(head.filter((c) => c.kind === "rowField").map((c) => c.text), r.rowFields.map((f) => f.label))) bad.push(`${name}: Zeilenfelder nicht beschriftet`);
              if (r.columnField && head.filter((c) => c.kind === "columnField").map((c) => c.text).join() !== r.columnField.label) bad.push(`${name}: Spaltendimension nicht beschriftet`);
              if (!r.columnField && head.some((c) => c.kind === "columnField" || c.kind === "member" || c.kind === "total")) bad.push(`${name}: Spaltenkopf ohne Spaltendimension`);
              if (head.some((c) => c.kind !== "corner" && c.text.trim() === "")) bad.push(`${name}: leere Kopfzelle`);
              if ((columns.length > 0 && totalColumn === true) !== t.leaves.some((l) => l.kind === "total")) bad.push(`${name}: Summenspalte falsch`);
              // the flat export has the same columns and lines
              const lines = resultCsv(r).trimEnd().split("\r\n");
              if (lines.length !== 1 + t.body.length + (t.foot ? 1 : 0)) bad.push(`${name}: CSV mit falscher Zeilenzahl`);
              if (lines.some((l) => l.split(";").length !== t.rowHeads + t.leaves.length)) bad.push(`${name}: CSV mit falscher Spaltenzahl`);
            }
          }
        }
      }
    }
  }
  check(`${count} Kombinationen: Raster vollständig, alle Achsen beschriftet, CSV deckungsgleich`, bad.length === 0, bad.slice(0, 5).join(" | "));
}

// ── 7. Edge cases ─────────────────────────────────────────────────────────────
console.log("\nRandfälle");
{
  const empty = run({ measures: ["totalprice"], columns: ["depositpaid"], filters: [{ dim: "Queue", members: ["gibtsnicht"] }] });
  const t = cubeTable(empty);
  check("Spaltendimension ohne ein einziges Element: kein Spaltenkopf, Raster bleibt gültig", empty.columnMeta.length === 0 && t.head.length === 1 && kinds(t.head[0]) === "corner" && gridError(t) === null, gridError(t) ?? "");

  const none = run({ measures: ["totalprice"], rows: ["Queue"], filters: [{ dim: "Queue", members: ["gibtsnicht"] }] });
  check("keine Zeilen: nur der Kopf", cubeTable(none).body.length === 0 && cubeTable(none).foot === undefined && gridError(cubeTable(none)) === null);
}

// ── 8. CSV ────────────────────────────────────────────────────────────────────
console.log("\nCSV");
{
  const cross = resultCsv(run({ measures: ["totalprice", "schnitt"], rows: ["Queue"], columns: ["depositpaid"], totalColumn: true })).split("\r\n");
  check(
    "Kopfzeile nennt Stufe, Element, Kennzahl und Einheit",
    cross[0] === "Queue;Depositpaid: true · Totalprice;Depositpaid: true · Preis je Buchung (€);Depositpaid: false · Totalprice;Depositpaid: false · Preis je Buchung (€);Total · Totalprice;Total · Preis je Buchung (€)",
    cross[0],
  );
  check("Zeile mit Dezimalkomma, Summenzeile am Ende", cross[1] === "Support;805;805;120;120;925;462,5" && cross[4] === "Total;1545;515;250;83,3;1795;299,2", `${cross[1]} | ${cross[4]}`);
  const two = resultCsv(run({ measures: ["anzahl"], rows: ["firstname", "lastname"] })).split("\r\n");
  check("zwei Zeilendimensionen: das äußere Element steht in jeder Zeile", two[0] === "Firstname;Lastname;Buchungen" && two[1] === "Mary;Brown;1" && two[2] === "Mary;Jones;1" && two[5] === "Total;;6", two.join(" | "));
  const single = resultCsv(run({ measures: ["anzahl"] })).split("\r\n");
  check("ohne Zeilendimension: eine Zeile „Total“", single[0] === ";Buchungen" && single[1] === "Total;6", single.join(" | "));
}

console.log(failed ? `\n${failed} CHECK(S) FEHLGESCHLAGEN` : "\nAlle Checks bestanden.");
process.exit(failed ? 1 : 0);
