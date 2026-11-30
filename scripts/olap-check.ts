// OLAP-Checks: Zeit ist EINE Dimension mit echter Hierarchie (eazyBI-Semantik).
//
// Pro eingebautem Cube mit Zeit-Gruppenkopf (Ebenen grob → fein, z. B.
// eingang: Jahr > Monat > Zeit > Tag > Wochentag; mitarbeiter: Monat > Zeit)
// wird auf sampleRows (Team "technical") geprüft:
//   1. jede Ebene = direkt aus den Facts (Summen exakt, Ø mit Rundungstoleranz)
//   2. Aufwärtssummen über die Ebenen: die feinen Zellen, deren Baum-Elternteil
//      das grobe Mitglied ist, summieren zum groben Wert; überschreiten Wochen
//      eine Monatsgrenze, ist die Abweichung von der Literalformel exakt die
//      Summe der Grenz-Facts (kein Datenverlust, keine Doppelzählung)
//   3. Ø-Maße: grober Wert = gewichteter Mittelwert der feineren Zellen
//   4. Slicing: dasselbe unter einem Queue-Filter
//   5. Mitglieder jeder Ebene = Knoten der Ebene in der Hierarchie; Wochentag flach
//   6. Nonempty-Default (nur Mitglieder mit Daten) vs. showEmpty (alle Mitglieder)
//   7. MDX-Subset === strukturierte Query
//   8. Gesamtwert levelunabhängig; jede Woche gehört genau einem Jahr
import { CUBES } from "../src/lib/cube/cubes";
import { BUILTIN_DEFINITIONS } from "../src/lib/cube/builtin";
import { sampleRows } from "../src/lib/cube/dataset";
import { TIME_PARTS, daysFromRows, factsFromRows, timeHierarchies } from "../src/lib/cube/definition";
import type { HierNode } from "../src/lib/cube/definition";
import { dimensionMembers, executeQuery } from "../src/lib/cube/engine";
import { parseMdx } from "../src/lib/cube/mdx";
import { executeMdx } from "../src/lib/cube/eval";
import type { CubeFact, CubeMeasure } from "../src/lib/cube/schema";

const CHAIN = ["Jahr", "Monat", "Zeit", "Tag"] as const; // Tiefe der Bäume
const WEEKDAYS = ["Mo", "Di", "Mi", "Do", "Fr", "Sa", "So"];
const AVG_TOL = 0.05 + 1e-6; // die Engine rundet Ø-Werte auf 1 Dezimale

function check(name: string, ok: boolean, extra = "") {
  console.log(`${ok ? "ok  " : "FAIL"} – ${name}${extra ? ` (${extra})` : ""}`);
  if (!ok) process.exitCode = 1;
}

const depthOf = (lvl: string) => CHAIN.indexOf(lvl as (typeof CHAIN)[number]);

/** Keys aller Knoten des Baums auf Tiefe d (0 = Wurzel). */
function keysAt(nodes: HierNode[], d: number): string[] {
  const out: string[] = [];
  const walk = (ns: HierNode[], i: number) => {
    for (const n of ns) {
      if (i === d) out.push(n.key);
      if (n.children?.length) walk(n.children, i + 1);
    }
  };
  walk(nodes, 0);
  return out;
}

/** Map: Knotel-Key auf Tiefe d → Key seines direkten Elternteils. */
function parentOf(nodes: HierNode[], d: number): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (ns: HierNode[], i: number, parent: string) => {
    for (const n of ns) {
      if (i === d) out.set(n.key, parent);
      if (n.children?.length) walk(n.children, i + 1, n.key);
    }
  };
  walk(nodes, 0, "");
  return out;
}

function setEq(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const s = new Set(a);
  return b.every((x) => s.has(x));
}

function main(): void {
  const rows = sampleRows();
  for (const cube of CUBES) {
    const def = BUILTIN_DEFINITIONS.find((d) => d.id === cube.id);
    if (!def) continue; // registrierte Cubes sind für das Script irrelevant
    const head = cube.dimensions.find((d) => d.levels?.length);
    console.log(`\n── ${cube.id} · ${cube.label} ──`);
    if (!head) {
      check(`${cube.id}: kein Zeit-Level (Cube ohne Zeit, wie erwartet)`, cube.dimensions.every((d) => !d.levels));
      continue;
    }

    const levels = head.levels!.map((l) => l.key);
    check(`${cube.id}: Zeit-Gruppenkopf ${head.key} mit Ebenen ${levels.join(" > ")}`, levels.length >= 2);

    const facts = factsFromRows(def, rows, ["technical"]);
    const days = daysFromRows(def, rows, ["technical"]);
    const h = timeHierarchies(days, def.timeParts ?? TIME_PARTS);
    const ms = dimensionMembers(cube, facts);
    const sumMeasures = cube.measures.filter((m) => !m.hidden && m.aggregate === "sum");
    const avgMeasures = cube.measures.filter((m) => !m.hidden && m.aggregate === "avg");

    for (const lvl of levels) {
      if (lvl === "Wochentag") check(`${cube.id}: Wochentag ohne Hierarchie (flache fixe Mitglieder)`, !("Wochentag" in h));
      else check(`${cube.id}: Ebene ${lvl} mit Hierarchie-Baum`, Array.isArray(h[lvl]) && h[lvl]!.length > 0, `${h[lvl]!.length} Wurzel${h[lvl]!.length > 1 ? "n" : ""}`);
    }

    type Flt = { dim: string; members: string[] };
    const query = (L: string, mk: string, flt?: Flt, empty?: boolean) =>
      executeQuery(cube, facts, { measures: [mk], rows: [L], columns: [], filters: flt ? [flt] : [], ...(empty ? { showEmpty: true } : {}) });
    const valueAt = (r: ReturnType<typeof query>, key: string): number | null | undefined => {
      const row = r.rows.find((x) => x.keys[0] === key);
      return row ? row.values[0] : undefined;
    };

    // 1. Grundierung: jede Ebene direkt aus den Facts
    const ground = (L: string, m: CubeMeasure, flt?: Flt): void => {
      const r = query(L, m.key, flt);
      const okF = (f: CubeFact) =>
        f.measure === m.key && f.dims[L] !== undefined && (!flt || (f.dims[flt.dim] !== undefined && f.dims[flt.dim] === flt.members[0]));
      const fm = facts.filter(okF);
      const members = [...new Set(fm.map((f) => f.dims[L]!))];
      const keys = r.rows.map((x) => x.keys[0]);
      let ok = setEq(keys, members);
      let bad = "";
      if (ok) {
        for (const c of members) {
          const list = fm.filter((f) => f.dims[L] === c);
          const v = valueAt(r, c);
          if (m.aggregate === "sum") {
            const s = list.reduce((a, f) => a + f.value, 0);
            if (v !== s) { ok = false; bad = `${c}: Engine ${v} ≠ Facts ${s}`; break; }
          } else if (Math.abs((v as number) - (list.reduce((a, f) => a + f.value, 0) / list.length)) > AVG_TOL) {
            ok = false; bad = `${c}: Engine ${v} ≠ Ø ${list.reduce((a, f) => a + f.value, 0) / list.length}`; break;
          }
        }
      }
      check(`${cube.id}: ${m.label} @ ${L}${flt ? ` (Queue=${flt.members[0]})` : ""} = direkt aus den Facts`, ok, bad || `${keys.length} Mitglieder`);
    };
    for (const m of [...sumMeasures, ...avgMeasures]) for (const L of levels) ground(L, m);

    // 2. + 3. Aufwärtssummen / gewichtete Ø je Ebenenpaar
    const pair = (C: string, F: string, m: CubeMeasure, flt?: Flt): void => {
      const parent = parentOf(h[F]!, depthOf(F));
      const okF = (f: CubeFact) =>
        f.measure === m.key && f.dims[C] !== undefined && f.dims[F] !== undefined && (!flt || (f.dims[flt.dim] !== undefined && f.dims[flt.dim] === flt.members[0]));
      const fm = facts.filter(okF);
      const straddle = fm.filter((f) => parent.get(f.dims[F]!) !== f.dims[C]);
      const tag = flt ? ` (Queue=${flt.members[0]})` : "";
      if (m.aggregate !== "sum") {
        const rC = query(C, m.key, flt);
        let ok = true, bad = "";
        for (const c of rC.rows.map((x) => x.keys[0])) {
          const byF = new Map<string, { sum: number; n: number }>();
          for (const f of fm) if (f.dims[C] === c) {
            const cell = byF.get(f.dims[F]!) ?? { sum: 0, n: 0 };
            cell.sum += f.value;
            cell.n += 1;
            byF.set(f.dims[F]!, cell);
          }
          const N = [...byF.values()].reduce((a, x) => a + x.n, 0);
          const W = [...byF.values()].reduce((a, x) => a + (x.sum / x.n) * x.n, 0) / N;
          if (Math.abs((valueAt(rC, c) as number) - W) > AVG_TOL) { ok = false; bad = `${c}: Engine ${valueAt(rC, c)} ≠ gewichtet ${W.toFixed(3)}`; break; }
        }
        check(`${cube.id}: ${m.label}: ${C} = gewichteter Ø der ${F}-Zellen${tag}`, ok, bad || "alle C-Mitglieder");
        return;
      }
      const rC = query(C, m.key, flt);
      const rF = query(F, m.key, flt);
      const below = (c: string): number => [...parent.entries()].filter(([, p]) => p === c).reduce((a, [f]) => a + (valueAt(rF, f) ?? 0), 0);
      let ok = true, bad = "";
      if (straddle.length === 0) {
        for (const c of rC.rows.map((x) => x.keys[0])) {
          if (valueAt(rC, c) !== below(c)) { ok = false; bad = `${c}: Engine ${valueAt(rC, c)} ≠ Σ ${below(c)}`; break; }
        }
        check(`${cube.id}: ${m.label}: ${C} = Σ der ${F}-Zellen mit Baum-Elternteil ${C}${tag}`, ok, bad || "Literalformel, alle C-Mitglieder");
      } else {
        for (const c of rC.rows.map((x) => x.keys[0])) {
          const inn = straddle.filter((f) => f.dims[C] === c).reduce((a, f) => a + f.value, 0);
          const out = fm.filter((f) => f.dims[C] !== c && parent.get(f.dims[F]!) === c).reduce((a, f) => a + f.value, 0);
          if (below(c) !== (valueAt(rC, c) as number) - (inn - out)) {
            ok = false; bad = `${c}: Literal-Σ ${below(c)} ≠ Engine ${valueAt(rC, c)} − Grenz(${inn}−${out})`; break;
          }
        }
        const per = new Map<string, number>();
        for (const f of straddle) per.set(f.dims[F]!, (per.get(f.dims[F]!) ?? 0) + 1);
        check(`${cube.id}: ${m.label}: ${C}→${F} Abweichung von der Literalformel = exakt die Grenz-Facts${tag}`, ok, bad || [...per.entries()].map(([w, n]) => `${w}:${n}`).join(" "));
      }
    };
    for (let i = 0; i + 1 < levels.length; i++) {
      const C = levels[i], F = levels[i + 1];
      if (F === "Wochentag") continue;
      for (const m of sumMeasures) pair(C, F, m);
      for (const m of avgMeasures) pair(C, F, m);
    }

    // 4. Slicing: Queue = erstes Mitglied aus dimensionMembers
    const firstQueue = ms.Queue?.[0]?.key;
    if (firstQueue) {
      const flt: Flt = { dim: "Queue", members: [firstQueue] };
      for (const m of sumMeasures) for (const L of levels) if (L !== "Wochentag") ground(L, m, flt);
      for (let i = 0; i + 1 < levels.length; i++) {
        const C = levels[i], F = levels[i + 1];
        if (F === "Wochentag") continue;
        for (const m of sumMeasures) pair(C, F, m, flt);
      }
    } else {
      check(`${cube.id}: Slicing`, false, "keine Queue-Dimension");
    }

    // 5. Mitglieder = Knoten der Ebene in der Hierarchie
    for (const L of levels) {
      if (L === "Wochentag") {
        check(`${cube.id}: Wochentag-Mitglieder = Mo..So in fester Reihenfolge`, JSON.stringify((ms.Wochentag ?? []).map((x) => x.key)) === JSON.stringify(WEEKDAYS), (ms.Wochentag ?? []).map((x) => x.key).join(","));
      } else {
        const tree = keysAt(h[L]!, depthOf(L));
        const mem = (ms[L] ?? []).map((x) => x.key);
        check(`${cube.id}: Mitglieder ${L} = Knoten der Ebene in der Hierarchie`, setEq(mem, tree), `${mem.length} Mitglieder`);
      }
    }

    // 6. Nonempty-Default vs. showEmpty
    const m0 = sumMeasures[0];
    for (const L of levels) {
      const r0 = query(L, m0.key);
      const withData = [...new Set(facts.filter((f) => f.measure === m0.key && f.dims[L] !== undefined).map((f) => f.dims[L]!))];
      check(`${cube.id}: Nonempty-Default ${L}: nur Mitglieder mit Daten`, setEq(r0.rows.map((x) => x.keys[0]), withData), `${r0.rows.length} Zeilen`);
      const rE = query(L, m0.key, undefined, true);
      const all = [...new Set(facts.filter((f) => f.dims[L] !== undefined).map((f) => f.dims[L]!))];
      const nullsOk = rE.rows.every((x) => (x.values[0] === null) === !facts.some((f) => f.measure === m0.key && f.dims[L] === x.keys[0]));
      check(`${cube.id}: showEmpty ${L}: alle Mitglieder, leere Zellen null, Gesamt unverändert`, setEq(rE.rows.map((x) => x.keys[0]), all) && nullsOk && rE.totals[0] === r0.totals[0], `${rE.rows.length} Zeilen, ${rE.rows.filter((x) => x.values[0] === null).length} leer`);
    }
    if (levels.includes("Wochentag")) {
      const wd = facts.map((f) => f.dims["Wochentag"]).filter((v): v is string => v !== undefined);
      check(`${cube.id}: Wochentag: Daten enthalten alle 7 Wochentage (Schema-Mitglieder = Daten-Mitglieder)`, setEq([...new Set(wd)], WEEKDAYS));
      if (firstQueue) {
        const rF = query("Wochentag", m0.key, { dim: "Queue", members: [firstQueue] }, true);
        const allWd = [...new Set(facts.filter((f) => f.dims["Wochentag"] !== undefined).map((f) => f.dims["Wochentag"]!))];
        check(`${cube.id}: showEmpty + Queue-Filter: Mitgliedsliste aus allen Facts (Filter schränkt nur die Werte ein)`, setEq(rF.rows.map((x) => x.keys[0]), allWd) && rF.totals[0] === query("Wochentag", m0.key, { dim: "Queue", members: [firstQueue] }).totals[0], `${rF.rows.length} Zeilen, ${rF.rows.filter((x) => x.values[0] === null).length} leer`);
      }
    }

    // 7. MDX === strukturierte Query
    if (cube.id === "eingang") {
      for (const m of sumMeasures) {
        const s = query("Zeit", m.key);
        const x = executeMdx(cube, facts, parseMdx(`SELECT {Measures.${m.key}} ON COLUMNS, {[Zeit].Members} ON ROWS FROM [eingang]`));
        const same =
          JSON.stringify(s.rows.map((r) => [r.key, r.values])) === JSON.stringify(x.rows.map((r) => [r.key, r.values])) &&
          JSON.stringify(s.totals) === JSON.stringify(x.totals);
        check(`${cube.id}: MDX === strukturierte Query (${m.label} @ Zeit)`, same, `${s.rows.length} Zeilen`);
      }
    }

    // 8. Gesamt levelunabhängig; jede Woche genau einem Jahr zugeordnet
    const ref = query(levels[0], m0.key).totals[0];
    for (const L of levels) {
      const r = query(L, m0.key);
      const s = r.rows.reduce((a, x) => a + (x.values[0] ?? 0), 0);
      check(`${cube.id}: Gesamt (${m0.label}) levelunabhängig @ ${L}`, s === r.totals[0] && r.totals[0] === ref, `Σ Zeilen ${s} = Gesamt ${r.totals[0]}`);
    }
    if (h.Zeit) {
      const weekYear = new Map<string, string>();
      let dup = false;
      for (const y of h.Zeit) for (const mth of y.children ?? []) for (const w of mth.children ?? []) {
        if (weekYear.has(w.key) && weekYear.get(w.key) !== y.key) dup = true;
        weekYear.set(w.key, y.key);
      }
      const factWeeks = [...new Set(facts.filter((f) => f.dims["Zeit"] !== undefined).map((f) => f.dims["Zeit"]!))];
      check(`${cube.id}: jede Woche gehört genau einem Jahr (eazyBI-Wochen-Hierarchie)`, !dup && setEq([...weekYear.keys()], factWeeks), `${weekYear.size} Wochen`);
    }
  }
}

main();
