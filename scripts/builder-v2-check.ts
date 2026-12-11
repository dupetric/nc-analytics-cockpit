/**
 * Report-builder v2 pure model check: `npm run builder2:check`
 *
 * Verifies the pure v2 editor model (`model.ts`, `measures.ts`, `hierarchyTree.ts`)
 * and `spec.ts` v2 round-trips without React or DOM:
 *   1. Dimension placement, zone moves, reordering, removal, and dual axis+page state
 *   2. Measures card movement across all zones & non-removability (and >= 1 measure)
 *   3. Dimension selection modes (`all`, `level`, `members`), additive chips,
 *      deselecting expanded `All` (`hiddenParents`), `drilledLevel`, `expanded`,
 *      `expandAll` / `collapseAll`, hierarchy switching, `timeFilter`, bookmarks
 *   4. Page filters (single & multiple, All clears `spec.page`, axis independence)
 *   5. All `CUBE_LIMITS.v2` limits enforced in the model with structured `Refusal` codes
 *   6. Opening 3 real v1 examples from `scripts/builder-check.ts` via `upgradeQuery`
 *      with identical engine results + "open without edit does not rewrite" invariant
 *   7. Full v2 round-trip: Model -> Query v2 -> MDX (`analysisToMdx`) -> `analysisFromMdx` -> Model
 *   8. Undo / Redo across all new v2 actions
 *   9. Hierarchy tree builder & cascading Nonempty pruning + DE/EN i18n key parity
 *
 * Exits with code 1 on any failure.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  addBookmark,
  ALL_REFUSAL_CODES,
  axisDims,
  dimSpec,
  EMPTY_V2_QUERY,
  isRefusal,
  placedDimensions,
  loadReportFromMdx,
  MAX_AXIS_DIMS,
  MAX_BOOKMARKS,
  MAX_EXPANDED,
  MAX_MEMBERS,
  MAX_PAGES,
  MAX_PLACED_DIMS,
  measuresZone,
  moveDimension,
  openAnalysis,
  pageSelection,
  placeDimension,
  removeBookmark,
  removeDimension,
  reorderInZone,
  sameAnalysis,
  selectLevel,
  selectPageMemberSingle,
  serializeIfChanged,
  setDimensionMode,
  setDrilledLevel,
  setExpandAll,
  setExpanded,
  setHideEmpty,
  setNonEmpty,
  setPageMembers,
  setTimeFilter,
  setTotals,
  summarizeDimension,
  switchHierarchy,
  toggleAxisMember,
  toggleExpandedPath,
  togglePageDimension,
  togglePageMemberMulti,
  type Refusal,
} from "../src/components/report/builder/model";
import {
  applyHeaderAction,
  deleteCalculated,
  deleteCalculatedMember,
  MAX_MEASURES,
  onlyMeasure,
  removeMeasure,
  reorderMeasure,
  saveCalculated,
  saveCalculatedMember,
  toggleMeasure,
} from "../src/components/report/builder/measures";
import { buildHierarchyTreeNodes, filterTreeNodes } from "../src/components/report/builder/hierarchyTree";
import { isDefaultSpec, placeWithStaged, specToStage, stagedQuery, stagedSpecOf } from "../src/components/report/builder/staged";
import { buildLogicalDimensionMembers } from "../src/lib/cube/api";
import { BUILTIN_DEFINITIONS } from "../src/lib/cube/builtin";
import { CUBES, getCube } from "../src/lib/cube/cubes";
import { sampleRows } from "../src/lib/cube/dataset";
import { executeQuery } from "../src/lib/cube/engine";
import { buildCubeIndex } from "../src/lib/cube/fact-index";
import { sampleFacts } from "../src/lib/cube/facts";
import { queryCubeErrors } from "../src/lib/cube/guard";
import {
  ALL_MEMBER_KEY,
  CUBE_LIMITS,
  cubeQueryError,
  cubeQuerySchema,
  cubeQueryV2Schema,
  MEASURES_DIM,
  TIME_DIM_KEY,
  type CubeQuery,
  type CubeQueryV2,
  type DimensionSpec,
} from "../src/lib/cube/query";
import { logicalDimension, type CubeDef } from "../src/lib/cube/schema";
import {
  analysisFromMdx,
  analysisToMdx,
  type AnalysisV2,
} from "../src/lib/report/editor/builder/spec";

let passed = 0;
let failed = 0;

function check(name: string, cond: boolean, detail = ""): void {
  if (cond) {
    passed++;
    console.log(`  ok   – ${name}`);
  } else {
    failed++;
    console.error(`  FAIL – ${name}${detail ? ` (${detail})` : ""}`);
  }
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

function unwrap<T>(v: T | Refusal, label: string): T {
  if (isRefusal(v)) {
    throw new Error(`Unexpected refusal in "${label}": ${v.refused}`);
  }
  return v;
}

const eingang = getCube("eingang")!;

const baseV2: CubeQueryV2 = {
  ...EMPTY_V2_QUERY,
  measures: ["eingang"],
};

// ── 1. Placement, Moves, Reordering & Removal ────────────────────────────────
console.log("1. Platzieren, Verschieben, Umsortieren & Entfernen");
{
  // Place into rows, columns, pages with and without target index
  const r1 = unwrap(placeDimension(baseV2, "Queue", "rows", undefined, eingang), "place Queue rows");
  check(
    "Dimension in Rows legen (flache Dimension startet auf eigener Ebene)",
    same(axisDims(r1, "rows"), ["Queue"]) && dimSpec(r1, "Queue").mode === "level" && dimSpec(r1, "Queue").level === "Queue",
    JSON.stringify(r1),
  );

  const r2 = unwrap(placeDimension(r1, TIME_DIM_KEY, "rows", 0, eingang), "place Time rows@0");
  check(
    "Dimension an Position 0 in Rows legen (Multi-Level startet auf mode: all)",
    same(axisDims(r2, "rows"), [TIME_DIM_KEY, "Queue"]) && dimSpec(r2, TIME_DIM_KEY).mode === "all",
    JSON.stringify(r2.rows),
  );

  const r3 = unwrap(placeDimension(r2, "Prioritaet", "columns", undefined, eingang), "place Prioritaet cols");
  check(
    "Dimension in Columns legen (landet standardmäßig vor Measures)",
    same(axisDims(r3, "columns"), ["Prioritaet", MEASURES_DIM]),
    JSON.stringify(r3.columns),
  );

  const r4 = unwrap(placeDimension(r3, "Kanal", "columns", 2, eingang), "place Kanal cols@2");
  check(
    "Dimension an exakte Zielposition hinter Measures in Columns legen",
    same(axisDims(r4, "columns"), ["Prioritaet", MEASURES_DIM, "Kanal"]),
    JSON.stringify(r4.columns),
  );

  const r5 = unwrap(placeDimension(r4, "Team", "pages", 0, eingang), "place Team pages@0");
  check(
    "Dimension in Page filters legen",
    same(axisDims(r5, "pages"), ["Team"]) && dimSpec(r5, "Team").page === undefined,
    JSON.stringify(r5.pages),
  );

  // Move between zones
  const m1 = unwrap(moveDimension(r5, "Queue", "rows", "columns", 0, eingang), "move Queue rows->cols@0");
  check(
    "Dimension von Rows nach Columns@0 verschieben",
    same(axisDims(m1, "rows"), [TIME_DIM_KEY]) && same(axisDims(m1, "columns"), ["Queue", "Prioritaet", MEASURES_DIM, "Kanal"]),
    JSON.stringify({ rows: m1.rows, cols: m1.columns }),
  );

  // Reorder inside zone
  const re1 = reorderInZone(m1, "columns", "Kanal", 1);
  check(
    "Umsortieren innerhalb Columns (Kanal von 3 nach 1)",
    same(axisDims(re1, "columns"), ["Queue", "Kanal", "Prioritaet", MEASURES_DIM]),
    JSON.stringify(re1.columns),
  );

  const re2 = reorderInZone(re1, "columns", "Kanal", 1);
  check("Umsortieren auf eigene Position ist unverändert", same(re2, re1));

  // Dual axis + page filter via togglePageDimension
  const dual = unwrap(togglePageDimension(r1, "Queue", eingang), "togglePageDimension on");
  const dualSel = unwrap(selectPageMemberSingle(dual, "Queue", { t: "m", k: "Rootserver" }), "page sel on dual");
  check(
    "Dimension gleichzeitig in Rows und Page filters mit eigener Seitenauswahl",
    same(axisDims(dualSel, "rows"), ["Queue"]) &&
      same(axisDims(dualSel, "pages"), ["Queue"]) &&
      dimSpec(dualSel, "Queue").mode === "level" &&
      same(pageSelection(dualSel, "Queue"), [{ t: "m", k: "Rootserver" }]),
  );

  const offRows = unwrap(removeDimension(dualSel, "Queue", "rows", eingang), "remove Queue from rows");
  check(
    "Aus Rows entfernen behält Dimension und Auswahl in Page filters",
    axisDims(offRows, "rows").length === 0 &&
      same(axisDims(offRows, "pages"), ["Queue"]) &&
      same(pageSelection(offRows, "Queue"), [{ t: "m", k: "Rootserver" }]),
  );

  const offAll = unwrap(moveDimension(offRows, "Queue", "pages", "list", undefined, eingang), "drop Queue to list");
  check(
    "Zurück in Dimensions-Leiste (= entfernen) bereinigt dimensions-Eintrag",
    axisDims(offAll, "pages").length === 0 && offAll.dimensions.Queue === undefined,
    JSON.stringify(offAll),
  );
}

// ── 2. Measures Card: Movable & Never Removable ──────────────────────────────
console.log("\n2. Measures-Kärtchen: verschiebbar, nie entfernbar, >= 1 Kennzahl");
{
  const q1 = unwrap(placeDimension(baseV2, "Queue", "rows", undefined, eingang), "place Queue");
  check("Measures sitzt standardmäßig in Columns", measuresZone(q1) === "columns");

  const toRows = unwrap(moveDimension(q1, MEASURES_DIM, "columns", "rows", 0, eingang), "Measures->rows@0");
  check(
    "Measures nach Rows@0 verschieben",
    measuresZone(toRows) === "rows" && same(axisDims(toRows, "rows"), [MEASURES_DIM, "Queue"]) && axisDims(toRows, "columns").length === 0,
  );

  const toPages = unwrap(moveDimension(toRows, MEASURES_DIM, "rows", "pages", 0, eingang), "Measures->pages");
  check(
    "Measures nach Page filters verschieben",
    measuresZone(toPages) === "pages" && same(axisDims(toPages, "pages"), [MEASURES_DIM]) && same(axisDims(toPages, "rows"), ["Queue"]),
  );

  const backCols = unwrap(moveDimension(toPages, MEASURES_DIM, "pages", "columns", 0, eingang), "Measures->columns");
  check("Measures zurück nach Columns verschieben", measuresZone(backCols) === "columns" && same(axisDims(backCols, "columns"), [MEASURES_DIM]));

  // Measures cannot be removed from any zone
  const refRmCols = removeDimension(backCols, MEASURES_DIM, "columns", eingang);
  const refRmList = moveDimension(backCols, MEASURES_DIM, "columns", "list", undefined, eingang);
  const refRmRows = removeDimension(toRows, MEASURES_DIM, "rows", eingang);
  const refRmPages = removeDimension(toPages, MEASURES_DIM, "pages", eingang);
  check(
    "Measures aus Columns / Rows / Pages / per Drag in Leiste entfernen wird abgewiesen",
    isRefusal(refRmCols) &&
      refRmCols.code === "measuresNotRemovable" &&
      isRefusal(refRmList) &&
      refRmList.code === "measuresNotRemovable" &&
      isRefusal(refRmRows) &&
      refRmRows.code === "measuresNotRemovable" &&
      isRefusal(refRmPages) &&
      refRmPages.code === "measuresNotRemovable",
  );

  // Measure toggle, reorder, last measure cannot be deselected
  const refLast = toggleMeasure(baseV2, "eingang");
  const refLastRm = removeMeasure(baseV2, "eingang");
  check(
    "Letzte verbleibende Kennzahl lässt sich nicht abwählen",
    isRefusal(refLast) && refLast.code === "minOneMeasure" && isRefusal(refLastRm) && refLastRm.code === "minOneMeasure",
  );

  const twoM = unwrap(toggleMeasure(baseV2, "geschlossen"), "add geschlossen");
  const threeM = unwrap(toggleMeasure(twoM, "saldo"), "add saldo");
  const reorderedM = reorderMeasure(threeM, "saldo", "eingang");
  check("Kennzahlen hinzufügen und umsortieren", same(reorderedM.measures, ["saldo", "eingang", "geschlossen"]));
  const onlyOne = onlyMeasure(reorderedM, "geschlossen");
  check("onlyMeasure behält nur die gewählte Kennzahl", same(onlyOne.measures, ["geschlossen"]));
}

// ── 3. Dimension Modes, Levels, Members, Expand, Hierarchy, TimeFilter, Bookmarks
console.log("\n3. Modi, Ebenen, Mitglieder, Expand, Hierarchie, TimeFilter & Bookmarks");
{
  const withTime = unwrap(placeDimension(baseV2, TIME_DIM_KEY, "rows", undefined, eingang), "place Time");

  // Mode: level
  const byMonth = unwrap(selectLevel(withTime, TIME_DIM_KEY, "Monat", "default", eingang), "selectLevel Monat");
  check(
    "Ebene wählen (selectLevel) setzt mode=level und level=Monat",
    dimSpec(byMonth, TIME_DIM_KEY).mode === "level" && dimSpec(byMonth, TIME_DIM_KEY).level === "Monat",
  );

  // Additive member toggle from mode=all & mode=level
  const oneRel = unwrap(toggleAxisMember(byMonth, TIME_DIM_KEY, { t: "rel", id: "last_30_days" }, {}, eingang), "toggle rel from level");
  check(
    "Klick auf Chip im Ebenen-Modus wechselt zu mode=members mit diesem Chip",
    dimSpec(oneRel, TIME_DIM_KEY).mode === "members" && same(dimSpec(oneRel, TIME_DIM_KEY).members, [{ t: "rel", id: "last_30_days" }]),
  );

  const twoRel = unwrap(toggleAxisMember(oneRel, TIME_DIM_KEY, { t: "rel", id: "current_month" }, {}, eingang), "add second rel");
  check(
    "Zweiter Chip wird additiv hinzugefügt",
    same(dimSpec(twoRel, TIME_DIM_KEY).members, [{ t: "rel", id: "last_30_days" }, { t: "rel", id: "current_month" }]),
  );

  const backOne = unwrap(toggleAxisMember(twoRel, TIME_DIM_KEY, { t: "rel", id: "last_30_days" }, {}, eingang), "remove first rel");
  const backAll = unwrap(toggleAxisMember(backOne, TIME_DIM_KEY, { t: "rel", id: "current_month" }, {}, eingang), "remove last rel");
  check("Abwählen des letzten Chips fällt auf mode=all zurück", dimSpec(backAll, TIME_DIM_KEY).mode === "all" && dimSpec(backAll, TIME_DIM_KEY).members === undefined);

  // Expand, cascade collapse, deselect expanded All -> hiddenParents
  const exp1 = unwrap(toggleExpandedPath(withTime, TIME_DIM_KEY, ALL_MEMBER_KEY, eingang), "expand ALL");
  const exp2 = unwrap(toggleExpandedPath(exp1, TIME_DIM_KEY, "Jahr:2026", eingang), "expand 2026");
  const exp3 = unwrap(toggleExpandedPath(exp2, TIME_DIM_KEY, "Jahr:2026/Quartal:Q1 2026", eingang), "expand Q1");
  check(
    "toggleExpandedPath baut expanded-Liste auf",
    same(dimSpec(exp3, TIME_DIM_KEY).expanded, [ALL_MEMBER_KEY, "Jahr:2026", "Jahr:2026/Quartal:Q1 2026"]),
  );

  const hideAll = unwrap(toggleAxisMember(exp3, TIME_DIM_KEY, { t: "all" }, {}, eingang), "deselect expanded All");
  check(
    "Abwählen eines aufgeklappten All setzt hiddenParents und behält Kinder",
    same(dimSpec(hideAll, TIME_DIM_KEY).hiddenParents, [ALL_MEMBER_KEY]) && (dimSpec(hideAll, TIME_DIM_KEY).expanded?.length ?? 0) === 3,
  );

  const col2026 = unwrap(toggleExpandedPath(exp3, TIME_DIM_KEY, "Jahr:2026", eingang), "collapse 2026");
  check("Zuklappen eines Knotens entfernt Kind-Pfade kaskadierend", same(dimSpec(col2026, TIME_DIM_KEY).expanded, [ALL_MEMBER_KEY]));

  const expAll = setExpandAll(withTime, TIME_DIM_KEY, true);
  const colAll = setExpandAll(expAll, TIME_DIM_KEY, false);
  check("Expand all / Collapse all", dimSpec(expAll, TIME_DIM_KEY).expandAll === true && dimSpec(colAll, TIME_DIM_KEY).expandAll === undefined && dimSpec(colAll, TIME_DIM_KEY).expanded === undefined);

  // Drill into level
  const drilled = unwrap(setDrilledLevel(withTime, TIME_DIM_KEY, "Monat", eingang), "setDrilledLevel Monat");
  check("Drill into level setzt drilledLevel", dimSpec(drilled, TIME_DIM_KEY).drilledLevel === "Monat");

  // Explicit setExpanded
  const manualExp = unwrap(setExpanded(withTime, TIME_DIM_KEY, [ALL_MEMBER_KEY, "Jahr:2026"]), "setExpanded");
  check("setExpanded setzt explizite Pfade", same(dimSpec(manualExp, TIME_DIM_KEY).expanded, [ALL_MEMBER_KEY, "Jahr:2026"]));

  // TimeFilter (exact, relative, clear, invalid)
  const tfExact = unwrap(
    setTimeFilter(withTime, { from: { kind: "exact", day: "2026-01-01" }, to: { kind: "exact", day: "2026-06-30" } }, TIME_DIM_KEY, eingang),
    "timeFilter exact",
  );
  check(
    "timeFilter exakt setzen",
    dimSpec(tfExact, TIME_DIM_KEY).timeFilter?.from?.kind === "exact" && dimSpec(tfExact, TIME_DIM_KEY).timeFilter?.to?.kind === "exact",
  );

  const tfRel = unwrap(
    setTimeFilter(tfExact, { from: { kind: "relative", offset: -30, unit: "day" }, to: { kind: "relative", offset: 0, unit: "day" } }, TIME_DIM_KEY, eingang),
    "timeFilter rel",
  );
  check("timeFilter relativ setzen", dimSpec(tfRel, TIME_DIM_KEY).timeFilter?.from?.kind === "relative");

  const refTfQueue = setTimeFilter(withTime, { from: { kind: "exact", day: "2026-01-01" } }, "Queue", eingang);
  check("timeFilter auf Nicht-Zeitdimension abgewiesen", isRefusal(refTfQueue) && refTfQueue.code === "timeOnly");

  const refTfBadDate = setTimeFilter(withTime, { from: { kind: "exact", day: "2026-02-31" } }, TIME_DIM_KEY, eingang);
  check("timeFilter mit unmöglichem Datum (2026-02-31) abgewiesen", isRefusal(refTfBadDate) && refTfBadDate.code === "invalidTimeFilter");

  // Hierarchy switch preserves timeFilter, clears incompatible level/expanded/page
  const withPageAndExp = unwrap(selectPageMemberSingle(exp2, TIME_DIM_KEY, { t: "m", k: "2026", l: "Jahr" }), "time page sel");
  const withTf = unwrap(
    setTimeFilter(withPageAndExp, { from: { kind: "exact", day: "2026-01-01" } }, TIME_DIM_KEY, eingang),
    "add tf before switch",
  );
  const switched = unwrap(switchHierarchy(withTf, TIME_DIM_KEY, "weekly", eingang), "switch to weekly");
  check(
    "Hierarchie wechseln auf weekly bereinigt expanded/page und behält timeFilter",
    dimSpec(switched, TIME_DIM_KEY).hierarchy === "weekly" &&
      dimSpec(switched, TIME_DIM_KEY).mode === "all" &&
      dimSpec(switched, TIME_DIM_KEY).expanded === undefined &&
      dimSpec(switched, TIME_DIM_KEY).page === undefined &&
      dimSpec(switched, TIME_DIM_KEY).timeFilter?.from?.kind === "exact",
  );

  const refBadHier = switchHierarchy(withTime, TIME_DIM_KEY, "lunar", eingang);
  check("Unbekannte Hierarchie wird abgewiesen", isRefusal(refBadHier) && refBadHier.code === "unknownHierarchy");

  // Bookmarks
  const bm1 = unwrap(addBookmark(byMonth, TIME_DIM_KEY, { t: "m", k: "Nov 2026", l: "Monat" }, true), "addBookmark");
  check(
    "Bookmark hinzufügen (mit Auto-Auswahl)",
    same(dimSpec(bm1, TIME_DIM_KEY).bookmarks, [{ t: "m", k: "Nov 2026", l: "Monat" }]) &&
      dimSpec(bm1, TIME_DIM_KEY).mode === "members" &&
      same(dimSpec(bm1, TIME_DIM_KEY).members, [{ t: "m", k: "Nov 2026", l: "Monat" }]),
  );
  const bmDup = unwrap(addBookmark(bm1, TIME_DIM_KEY, { t: "m", k: "Nov 2026", l: "Monat" }, false), "addBookmark dup");
  check("Doppeltes Bookmark erzeugt keinen Duplikat-Eintrag", (dimSpec(bmDup, TIME_DIM_KEY).bookmarks?.length ?? 0) === 1);

  const bmRm = unwrap(removeBookmark(bm1, TIME_DIM_KEY, { t: "m", k: "Nov 2026", l: "Monat" }, true), "removeBookmark");
  check("Bookmark entfernen bereinigt bookmarks und Auswahl", dimSpec(bmRm, TIME_DIM_KEY).bookmarks === undefined && dimSpec(bmRm, TIME_DIM_KEY).mode === "all");

  // setDimensionMode direct
  const modRes = unwrap(setDimensionMode(withTime, TIME_DIM_KEY, "members", { members: [{ t: "rel", id: "current_year" }] }, eingang), "setDimensionMode");
  check("setDimensionMode auf members", dimSpec(modRes, TIME_DIM_KEY).mode === "members" && same(dimSpec(modRes, TIME_DIM_KEY).members, [{ t: "rel", id: "current_year" }]));
}

// ── 4. Page Filters (Single / Multiple / Independence) & Flags ───────────────
console.log("\n4. Seitenfilter (Einfach/Mehrfach) & Zonen-Flags");
{
  const q0 = unwrap(placeDimension(baseV2, "Team", "pages", undefined, eingang), "place Team pages");
  const s1 = unwrap(selectPageMemberSingle(q0, "Team", { t: "m", k: "technical" }), "page single");
  check("Seitenfilter Einfachauswahl setzt einzelnes Mitglied", same(pageSelection(s1, "Team"), [{ t: "m", k: "technical" }]));

  const m2 = unwrap(togglePageMemberMulti(s1, "Team", { t: "m", k: "basic" }), "page multi add");
  check("Seitenfilter Mehrfachauswahl ergänzt Mitglied", same(pageSelection(m2, "Team"), [{ t: "m", k: "technical" }, { t: "m", k: "basic" }]));

  const m1 = unwrap(togglePageMemberMulti(m2, "Team", { t: "m", k: "technical" }), "page multi remove 1");
  const m0 = unwrap(togglePageMemberMulti(m1, "Team", { t: "m", k: "basic" }), "page multi remove last");
  check("Abwählen des letzten Seitenfilter-Mitglieds löscht spec.page (All, nie leeres Array)", dimSpec(m0, "Team").page === undefined);

  const sAll = unwrap(selectPageMemberSingle(s1, "Team", null), "page single All");
  check("All im Seitenfilter löscht spec.page", dimSpec(sAll, "Team").page === undefined);

  // Nonempty, HideEmpty, Totals flags
  const ne1 = setNonEmpty(setNonEmpty(q0, "rows", false), "pages", true);
  check("Nonempty-Schalter für Rows (aus) und Pages (an)", ne1.nonEmpty?.rows === false && ne1.nonEmpty?.pages === true);
  const neDefault = setNonEmpty(setNonEmpty(ne1, "rows", true), "pages", false);
  check("Nonempty-Standardwerte werden nicht gespeichert", neDefault.nonEmpty === undefined);

  const he = setHideEmpty(setHideEmpty(q0, "rows", true), "columns", true);
  check("Hide empty für Rows & Columns", he.hideEmpty?.rows === true && he.hideEmpty?.columns === true);

  const tot = setTotals(setTotals(q0, "rows", false), "columns", true);
  check("Totals für Rows (aus) & Columns (an)", tot.totals?.rows === false && tot.totals?.columns === true);
}

// ── 5. CUBE_LIMITS.v2 Enforcement ────────────────────────────────────────────
console.log("\n5. Grenzen aus CUBE_LIMITS.v2 im Modell");
{
  const syntheticCube: CubeDef = {
    id: "synth",
    label: "Synth",
    description: "",
    dimensions: Array.from({ length: 12 }, (_, i) => ({ key: `D${i + 1}`, label: `Dim ${i + 1}` })),
    measures: Array.from({ length: 15 }, (_, i) => ({ key: `m${i + 1}`, label: `M ${i + 1}`, aggregate: "sum" as const })),
  };

  let qAxis: CubeQueryV2 = { ...EMPTY_V2_QUERY, measures: ["m1"] };
  for (let i = 1; i <= MAX_AXIS_DIMS; i++) {
    qAxis = unwrap(placeDimension(qAxis, `D${i}`, "rows", undefined, syntheticCube), `row D${i}`);
  }
  const refRow5 = placeDimension(qAxis, "D5", "rows", undefined, syntheticCube);
  check(`Max ${MAX_AXIS_DIMS} Dimensionen in Rows: 5. wird abgewiesen`, isRefusal(refRow5) && refRow5.code === "maxAxisDims");

  // Columns already has Measures (1) -> 3 more allowed, 4th regular (= 5th total) refused
  let qCols: CubeQueryV2 = { ...EMPTY_V2_QUERY, measures: ["m1"] };
  for (let i = 1; i <= MAX_AXIS_DIMS - 1; i++) {
    qCols = unwrap(placeDimension(qCols, `D${i}`, "columns", undefined, syntheticCube), `col D${i}`);
  }
  const refCol5 = placeDimension(qCols, "D4", "columns", undefined, syntheticCube);
  check(`Max ${MAX_AXIS_DIMS} Dimensionen in Columns (inkl. Measures): 5. wird abgewiesen`, isRefusal(refCol5) && refCol5.code === "maxAxisDims");

  // Max 8 total placed dimensions (Measures + 4 rows + 3 cols = 8 -> adding a page dim = 9th refused)
  let qFull: CubeQueryV2 = qAxis; // Measures (1) + D1..D4 (4) = 5
  qFull = unwrap(placeDimension(qFull, "D5", "columns", undefined, syntheticCube), "col D5");
  qFull = unwrap(placeDimension(qFull, "D6", "columns", undefined, syntheticCube), "col D6");
  qFull = unwrap(placeDimension(qFull, "D7", "columns", undefined, syntheticCube), "col D7"); // 8 total
  const ref9th = placeDimension(qFull, "D8", "pages", undefined, syntheticCube);
  check(`Max ${MAX_PLACED_DIMS} platzierte Dimensionen gesamt: 9. wird abgewiesen`, isRefusal(ref9th) && ref9th.code === "maxPlacedDims");

  // Moving an ALREADY placed dim between zones when at 8 total placed still works!
  const moveAtLimit = moveDimension(qFull, "D1", "rows", "pages", undefined, syntheticCube);
  check("Bei 8 platzierten Dimensionen bleibt Verschieben einer vorhandenen erlaubt", !isRefusal(moveAtLimit) && axisDims(moveAtLimit, "pages").includes("D1"));

  // Max 8 page filters (put Measures + 7 dims in pages = 8 -> 9th refused)
  let qPages: CubeQueryV2 = unwrap(moveDimension({ ...EMPTY_V2_QUERY, measures: ["m1"] }, MEASURES_DIM, "columns", "pages", undefined, syntheticCube), "M->pages");
  for (let i = 1; i <= MAX_PAGES - 1; i++) {
    qPages = unwrap(placeDimension(qPages, `D${i}`, "pages", undefined, syntheticCube), `page D${i}`);
  }
  const refPage9 = placeDimension(qPages, "D8", "pages", undefined, syntheticCube);
  check(`Max ${MAX_PAGES} Seitenfilter: 9. wird abgewiesen`, isRefusal(refPage9) && (refPage9.code === "maxPages" || refPage9.code === "maxPlacedDims"));

  // Max 12 measures
  let qMeas: CubeQueryV2 = { ...EMPTY_V2_QUERY, measures: ["m1"] };
  for (let i = 2; i <= MAX_MEASURES; i++) {
    qMeas = unwrap(toggleMeasure(qMeas, `m${i}`), `m${i}`);
  }
  const refM13 = toggleMeasure(qMeas, "m13");
  check(`Max ${MAX_MEASURES} Kennzahlen: 13. wird abgewiesen`, isRefusal(refM13) && refM13.code === "maxMeasures");

  // Max 300 members
  const tooManyMembers = Array.from({ length: MAX_MEMBERS + 1 }, (_, i) => ({ t: "m" as const, k: `v${i}` }));
  const refMem = setPageMembers(qPages, "D1", tooManyMembers);
  check(`Max ${MAX_MEMBERS} Mitglieder: 301. wird abgewiesen`, isRefusal(refMem) && refMem.code === "maxMembers");

  // Max 50 bookmarks
  let qBm: CubeQueryV2 = unwrap(placeDimension(baseV2, "Queue", "rows", undefined, eingang), "bm Queue");
  for (let i = 0; i < MAX_BOOKMARKS; i++) {
    qBm = unwrap(addBookmark(qBm, "Queue", { t: "m", k: `q_${i}` }, false), `bm ${i}`);
  }
  const refBm51 = addBookmark(qBm, "Queue", { t: "m", k: "q_overflow" }, false);
  check(`Max ${MAX_BOOKMARKS} Bookmarks: 51. wird abgewiesen`, isRefusal(refBm51) && refBm51.code === "maxBookmarks");

  // Max 200 expanded paths
  const refExp201 = setExpanded(qBm, "Queue", Array.from({ length: MAX_EXPANDED + 1 }, (_, i) => `p_${i}`));
  check(`Max ${MAX_EXPANDED} aufgeklappte Pfade: 201. wird abgewiesen`, isRefusal(refExp201) && refExp201.code === "maxExpanded");

  // Calculated measures (v2 tuple/if + format) & max 16 limit
  const withCalc = unwrap(
    saveCalculated(baseV2, eingang, {
      key: "calc_krit_share",
      label: "Kritisch %",
      expr: 'if(eingang > 0, tuple(eingang, Prioritaet="Kritisch") / eingang * 100, 0)',
      format: { kind: "decPercent", decimals: 1, unit: "%" },
    }),
    "saveCalculated v2",
  );
  check(
    "Berechnete Kennzahl mit v2-Formel (if + tuple) und Format gespeichert & ausgewählt",
    withCalc.measures.includes("calc_krit_share") && withCalc.calculated?.[0]?.format?.kind === "decPercent",
  );

  // Deleting calculated measure in use by another formula is refused
  const withChain = unwrap(
    saveCalculated(withCalc, eingang, { key: "calc_double", label: "Doppelt", expr: "calc_krit_share * 2" }),
    "saveCalculated chain",
  );
  const refDelUsed = deleteCalculated(withChain, eingang, "calc_krit_share");
  check("Löschen einer noch referenzierten berechneten Kennzahl wird abgewiesen", isRefusal(refDelUsed) && refDelUsed.code === "stillInUse");

  // Calculated member create & delete cleans up dimension refs
  const withCm = unwrap(
    saveCalculatedMember(
      unwrap(placeDimension(baseV2, "Prioritaet", "rows", undefined, eingang), "prio rows"),
      eingang,
      { dim: "Prioritaet", key: "cm_urgent", label: "Dringend", members: ["Kritisch", "Hoch"] },
    ),
    "saveCalculatedMember",
  );
  const withCmSelected = unwrap(toggleAxisMember(withCm, "Prioritaet", { t: "cm", k: "cm_urgent" }, {}, eingang), "select cm");
  const afterDelCm = unwrap(deleteCalculatedMember(withCmSelected, eingang, "Prioritaet", "cm_urgent"), "delete cm");
  check(
    "Berechnetes Mitglied anlegen, auswählen und sauber wieder löschen",
    (afterDelCm.calculatedMembers?.length ?? 0) === 0 && dimSpec(afterDelCm, "Prioritaet").mode === "all",
  );

  // Max 16 calculated measures
  let qCalc16: CubeQueryV2 = baseV2;
  for (let i = 1; i <= CUBE_LIMITS.v2.calculated; i++) {
    qCalc16 = unwrap(saveCalculated(qCalc16, eingang, { key: `calc_n${i}`, label: `C${i}`, expr: "eingang" }), `calc ${i}`);
  }
  const refCalc17 = saveCalculated(qCalc16, eingang, { key: "calc_n17", label: "C17", expr: "eingang" });
  check(`Max ${CUBE_LIMITS.v2.calculated} berechnete Kennzahlen: 17. wird abgewiesen`, isRefusal(refCalc17) && refCalc17.code === "maxCalculated");

  // Header actions: v2 calc, top + others, label filter
  const h1 = unwrap(applyHeaderAction(unwrap(placeDimension(baseV2, "Queue", "rows", undefined, eingang), "h rows"), { type: "toggleCalc", of: "eingang", fn: "statAvg" }, eingang), "statAvg");
  const h2 = unwrap(applyHeaderAction(h1, { type: "top", top: { measure: "eingang", n: 2, dir: "top", others: true } }, eingang), "top others");
  check("Header-Aktionen v2 (statAvg + Top N mit All others)", h2.calcs?.[0]?.fn === "statAvg" && h2.top?.others === true);
}

// ── 6. v1 Upgrade on Open (3 Real v1 Examples from builder-check.ts) & No-Rewrite
console.log("\n6. v1-Upgrade beim Öffnen (3 echte Beispiele) & „Nur öffnen ändert nichts“");
{
  const v1Examples: { name: string; cubeId: string; chart: "line" | "stacked" | "table"; query: CubeQuery }[] = [
    {
      name: "v1 Beispiel 1 (Zeitreihe eingang/geschlossen nach Zeit)",
      cubeId: "eingang",
      chart: "line",
      query: cubeQuerySchema.parse({ measures: ["eingang", "geschlossen"], rows: ["Zeit"] }),
    },
    {
      name: "v1 Beispiel 2 (Kreuztabelle tickets Queue × Alter)",
      cubeId: "tickets",
      chart: "stacked",
      query: cubeQuerySchema.parse({ measures: ["offene"], rows: ["Queue"], columns: ["Alter"] }),
    },
    {
      name: "v1 Beispiel 3 (Kreuztabelle mit Seitenfilter Team, pctOfTotal, Top 2, Summenspalte)",
      cubeId: "eingang",
      chart: "table",
      query: cubeQuerySchema.parse({
        measures: ["eingang"],
        rows: ["Queue"],
        columns: ["Prioritaet"],
        pages: ["Team"],
        filters: [{ dim: "Team", members: ["technical"] }],
        calcs: [{ of: "eingang", fn: "pctOfTotal" }],
        top: { measure: "eingang", member: "Hoch", n: 2, dir: "top" },
        totalColumn: true,
      }),
    },
  ];

  for (const ex of v1Examples) {
    const cube = getCube(ex.cubeId)!;
    const v1Mdx = analysisToMdx({ cube: ex.cubeId, chart: ex.chart, query: ex.query });
    const loaded = loadReportFromMdx(v1Mdx, CUBES);
    check(
      `${ex.name}: öffnet als gültiges v2-Modell`,
      loaded.analysis !== null && loaded.analysis.query.v === 2 && cubeQueryError(cube, loaded.analysis.query) === null,
      loaded.analysis ? (cubeQueryError(cube, loaded.analysis.query) ?? "") : "null",
    );

    // Untouched open MUST NOT rewrite v1 MDX!
    const serializedUntouched = serializeIfChanged(loaded.analysis, loaded);
    check(`${ex.name}: nur öffnen ändert MDX nicht`, serializedUntouched === v1Mdx);

    // Engine result parity between original v1 query and opened v2 query
    const facts = sampleFacts(ex.cubeId, "technical");
    const rV1 = executeQuery(cube, facts, ex.query);
    const rV2 = executeQuery(cube, facts, loaded.analysis!.query);
    check(
      `${ex.name}: Ergebnis-Parität (Zeilen, Spalten, Werte, Summen)`,
      same(rV2.columns, rV1.columns) &&
        same(rV2.rows.map((r) => [r.label, r.values]), rV1.rows.map((r) => [r.label, r.values])) &&
        same(rV2.totals, rV1.totals),
      JSON.stringify({ v1Cols: rV1.columns, v2Cols: rV2.columns, v1Totals: rV1.totals, v2Totals: rV2.totals }),
    );

    // After any edit, serializeIfChanged emits v2 MDX!
    const edited: AnalysisV2 = {
      ...loaded.analysis!,
      query: unwrap(toggleMeasure(loaded.analysis!.query, cube.measures.find((m) => !loaded.analysis!.query.measures.includes(m.key) && !m.hidden)!.key), "edit measure"),
    };
    const serializedEdited = serializeIfChanged(edited, loaded);
    check(
      `${ex.name}: nach Änderung wird v2 gespeichert`,
      serializedEdited !== null && serializedEdited !== v1Mdx && serializedEdited.includes('"v":2'),
    );
  }
}

// ── 7. Full Round-Trip: Model -> Query v2 -> MDX -> analysisFromMdx -> Model ─
console.log("\n7. Rundlauf Modell → Query v2 → MDX → analysisFromMdx → Modell");
{
  const complexQuery = cubeQueryV2Schema.parse({
    v: 2,
    measures: ["eingang", "geschlossen", "calc_krit_pct"],
    rows: [{ dim: MEASURES_DIM }],
    columns: [{ dim: TIME_DIM_KEY }, { dim: "Prioritaet" }],
    pages: ["Team", "Queue"],
    dimensions: {
      Time: {
        hierarchy: "weekly",
        mode: "all",
        expanded: [ALL_MEMBER_KEY],
        bookmarks: [{ t: "rel", id: "last_4_weeks" }],
        timeFilter: {
          from: { kind: "relative", offset: -30, unit: "day" },
          to: { kind: "relative", offset: 0, unit: "day" },
        },
      },
      Prioritaet: { mode: "level", level: "Prioritaet" },
      Team: { mode: "all", page: { members: [{ t: "m", k: "technical" }] } },
      Queue: { mode: "all" },
    },
    nonEmpty: { rows: true, pages: true },
    hideEmpty: { rows: true },
    totals: { rows: false, columns: true },
    calculated: [
      {
        key: "calc_krit_pct",
        label: "Anteil Kritisch",
        expr: 'if(eingang > 0, tuple(eingang, Prioritaet="Kritisch") / eingang * 100, 0)',
        format: { kind: "decPercent", decimals: 1, unit: "%" },
        unit: "%",
        decimals: 1,
      },
    ],
    calculatedMembers: [
      { dim: "Prioritaet", key: "cm_prio", label: "Prio Hoch+", members: ["Kritisch", "Hoch"] },
    ],
  });

  const a1: AnalysisV2 = { cube: "eingang", chart: "table", query: complexQuery };
  const mdx1 = analysisToMdx(a1);
  const parsedBack = analysisFromMdx(mdx1);
  check("analysisFromMdx liest v2-Report für den Baukasten (nicht mehr null)", parsedBack !== null && "v" in parsedBack.query && parsedBack.query.v === 2);
  check("Publish-Guard akzeptiert v2-MDX ohne Fehler", queryCubeErrors(mdx1) === null, queryCubeErrors(mdx1) ?? "");

  const reopened = parsedBack ? openAnalysis(parsedBack, eingang) : null;
  const mdx2 = reopened ? analysisToMdx(reopened) : "";
  // The model stores the canonical form (defaults such as `nonEmpty.rows: true` and `{ mode: "all" }` are left out).
  const canonical = analysisToMdx(openAnalysis(a1, eingang));
  const parsedAgain = analysisFromMdx(mdx2);
  const mdx3 = parsedAgain ? analysisToMdx(openAnalysis(parsedAgain, eingang)) : "";
  check("Rundlauf Modell → Query v2 → MDX → Modell ist stabil und verlustfrei", reopened !== null && sameAnalysis(openAnalysis(a1, eingang), reopened) && mdx2 === canonical && mdx3 === mdx2);
}

// ── 8. Undo / Redo across all v2 actions ─────────────────────────────────────
console.log("\n8. Undo/Redo über alle neuen v2-Aktionen");
{
  const initial: AnalysisV2 = { cube: "eingang", chart: "table", query: baseV2 };
  const steps: AnalysisV2[] = [initial];
  const push = (nextQ: CubeQueryV2 | Refusal, label: string) => {
    const q = unwrap(nextQ, label);
    const prev = steps[steps.length - 1]!;
    const next: AnalysisV2 = { ...prev, query: q };
    if (!sameAnalysis(prev, next)) steps.push(next);
  };

  push(placeDimension(steps[steps.length - 1]!.query, TIME_DIM_KEY, "rows", undefined, eingang), "undo: place Time");
  push(selectLevel(steps[steps.length - 1]!.query, TIME_DIM_KEY, "Monat", "default", eingang), "undo: level Monat");
  push(addBookmark(steps[steps.length - 1]!.query, TIME_DIM_KEY, { t: "rel", id: "last_30_days" }, true), "undo: bookmark");
  push(switchHierarchy(steps[steps.length - 1]!.query, TIME_DIM_KEY, "weekly", eingang), "undo: weekly");
  push(setTimeFilter(steps[steps.length - 1]!.query, { from: { kind: "exact", day: "2026-01-01" } }, TIME_DIM_KEY, eingang), "undo: tf");
  push(moveDimension(steps[steps.length - 1]!.query, MEASURES_DIM, "columns", "rows", 0, eingang), "undo: M->rows");
  push(placeDimension(steps[steps.length - 1]!.query, "Team", "pages", undefined, eingang), "undo: Team pages");
  push(selectPageMemberSingle(steps[steps.length - 1]!.query, "Team", { t: "m", k: "technical" }), "undo: page sel");

  // Simulate exact useHistory stack transitions (past / present / future)
  type Stack = { past: AnalysisV2[]; present: AnalysisV2; future: AnalysisV2[] };
  let stack: Stack = { past: [], present: initial, future: [] };
  for (const s of steps.slice(1)) {
    if (!sameAnalysis(stack.present, s)) {
      stack = { past: [...stack.past, stack.present], present: s, future: [] };
    }
  }
  const finalState = stack.present;
  check("Alle 8 v2-Schritte landen als distinkte Einträge in der History", stack.past.length === 8);

  // Undo all the way back to initial
  while (stack.past.length > 0) {
    const prev = stack.past[stack.past.length - 1]!;
    stack = { past: stack.past.slice(0, -1), present: prev, future: [stack.present, ...stack.future] };
  }
  check("Vollständiges Undo stellt den Ausgangszustand exakt wieder her", sameAnalysis(stack.present, initial) && stack.future.length === 8);

  // Redo all the way forward to finalState
  while (stack.future.length > 0) {
    const next = stack.future[0]!;
    stack = { past: [...stack.past, stack.present], present: next, future: stack.future.slice(1) };
  }
  check("Vollständiges Redo stellt den Endzustand exakt wieder her", sameAnalysis(stack.present, finalState) && stack.past.length === 8);
}

// ── 9. Summary, Hierarchy Tree Builder & DE/EN i18n Key Parity ───────────────
console.log("\n9. Kärtchen-Zusammenfassung, Hierarchiebaum & DE/EN-Übersetzungen");
{
  const timeLd = logicalDimension(eingang, TIME_DIM_KEY)!;
  const qThree = unwrap(
    setDimensionMode(
      unwrap(placeDimension(baseV2, TIME_DIM_KEY, "rows", undefined, eingang), "sum time"),
      TIME_DIM_KEY,
      "members",
      { level: "Monat", members: [{ t: "m", k: "Sep 2026", l: "Monat" }, { t: "m", k: "Okt 2026", l: "Monat" }, { t: "m", k: "Nov 2026", l: "Monat" }] },
      eingang,
    ),
    "sum 3 months",
  );
  const sum = summarizeDimension(qThree, timeLd);
  check("Zusammenfassung für 3 gewählte Monate liefert Ebene + Anzahl 3", sum.mode === "members" && sum.levelLabel === "Monat" && sum.count === 3, JSON.stringify(sum));

  // Hierarchy tree builder on real sample index
  const eingangDef = BUILTIN_DEFINITIONS.find((d) => d.id === "eingang")!;
  const idx = buildCubeIndex(eingangDef, sampleRows(), ["technical"], eingang);
  const logicalInfo = buildLogicalDimensionMembers(eingang, idx);
  const timeInfo = logicalInfo.find((d) => d.key === TIME_DIM_KEY)!;
  const defaultTree = buildHierarchyTreeNodes(timeInfo, "default");
  const weeklyTree = buildHierarchyTreeNodes(timeInfo, "weekly");
  check(
    "Zeit-Baum Default hat Jahr -> Quartal -> Monat -> Tag",
    defaultTree.length >= 1 &&
      defaultTree[0]!.level === "Jahr" &&
      (defaultTree[0]!.children?.[0]?.level === "Quartal") &&
      (defaultTree[0]!.children?.[0]?.children?.[0]?.level === "Monat") &&
      (defaultTree[0]!.children?.[0]?.children?.[0]?.children?.[0]?.level === "Tag"),
  );
  check(
    "Zeit-Baum Weekly hat IsoJahr -> IsoWoche -> Tag",
    weeklyTree.length >= 1 &&
      weeklyTree[0]!.level === "IsoJahr" &&
      (weeklyTree[0]!.children?.[0]?.level === "IsoWoche") &&
      (weeklyTree[0]!.children?.[0]?.children?.[0]?.level === "Tag"),
  );

  // Cascading filter prunes tree cleanly
  const firstMonth = defaultTree[0]?.children?.[0]?.children?.[0]?.key ?? "";
  const pruned = buildHierarchyTreeNodes(timeInfo, "default", {
    cascading: {
      dim: TIME_DIM_KEY,
      hierarchy: "default",
      keys: [],
      labels: [],
      byLevel: {
        Jahr: [defaultTree[0]!.key],
        Quartal: [defaultTree[0]!.children![0]!.key],
        Monat: [firstMonth],
        Tag: [defaultTree[0]!.children![0]!.children![0]!.children![0]!.key],
      },
    },
  });
  check(
    "Kaskadierendes Nonempty kürzt den Hierarchiebaum exakt auf verfügbare Knoten",
    pruned.length === 1 && pruned[0]!.children?.length === 1 && pruned[0]!.children[0]!.children?.length === 1 && pruned[0]!.children[0]!.children[0]!.children?.length === 1,
  );

  const filteredTree = filterTreeNodes(defaultTree, firstMonth);
  check("Baumsuche findet Monat samt Elternpfad", filteredTree.length >= 1 && filteredTree[0]!.children!.some((q) => q.children!.some((m) => m.key === firstMonth)));

  // Verify DE and EN messages have identical reportBuilder keys and cover every RefusalCode
  const rootDir = join(__dirname, "..");
  const de = JSON.parse(readFileSync(join(rootDir, "messages", "de.json"), "utf8")) as Record<string, unknown>;
  const en = JSON.parse(readFileSync(join(rootDir, "messages", "en.json"), "utf8")) as Record<string, unknown>;

  const collectKeys = (obj: unknown, prefix = ""): string[] => {
    if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return [prefix];
    return Object.entries(obj)
      .sort(([a], [b]) => a.localeCompare(b))
      .flatMap(([k, v]) => collectKeys(v, prefix ? `${prefix}.${k}` : k));
  };
  const deRb = (de as { reportBuilder?: Record<string, unknown> }).reportBuilder;
  const enRb = (en as { reportBuilder?: Record<string, unknown> }).reportBuilder;
  const deKeys = deRb ? collectKeys(deRb) : [];
  const enKeys = enRb ? collectKeys(enRb) : [];
  check("messages/de.json und messages/en.json haben identische reportBuilder-Schlüssel", deKeys.length > 30 && same(deKeys, enKeys), `de=${deKeys.length} en=${enKeys.length}`);

  const deErrors = (deRb?.errors ?? {}) as Record<string, unknown>;
  const enErrors = (enRb?.errors ?? {}) as Record<string, unknown>;
  const missingRefusalKeys = ALL_REFUSAL_CODES.filter((c) => typeof deErrors[c] !== "string" || typeof enErrors[c] !== "string");
  check("Jeder RefusalCode hat eine deutsche und englische Meldung", missingRefusalKeys.length === 0, missingRefusalKeys.join(", "));
}

// ── 10. Preselection of unplaced cards ("Dimensions" strip) ──────────────────
console.log("\n10. Vorauswahl nicht platzierter Kärtchen & englische Bezeichnungen");
{
  const base: CubeQueryV2 = { ...EMPTY_V2_QUERY, measures: ["eingang"], rows: [{ dim: "Time" }], columns: [{ dim: MEASURES_DIM }], dimensions: {} };
  const facts = sampleFacts("eingang", "technical");
  const resultOf = (q: CubeQueryV2) => JSON.stringify(executeQuery(eingang, facts, q).rows);

  // like in eazyBI the All member stays chosen next to the picked member
  const hasKritisch = (refs: DimensionSpec["members"]) => !!refs?.some((r) => r.t === "m" && r.k === "Kritisch");

  // choosing members on an unplaced card works on a scratch query only
  const scratch0 = stagedQuery(base, "Prioritaet", undefined);
  const picked = toggleAxisMember(scratch0, "Prioritaet", { t: "m", k: "Kritisch" }, {}, eingang);
  const spec = isRefusal(picked) ? undefined : stagedSpecOf(picked, "Prioritaet");
  check("Auswahl am nicht platzierten Kärtchen ergibt eine Vorauswahl (mode members)", spec?.mode === "members" && hasKritisch(spec.members));
  check("Vorauswahl verändert die Report-Query nicht", JSON.stringify(base.dimensions) === "{}" && !placedDimensions(base).has("Prioritaet"));
  check("Unberührtes Kärtchen hat keine Vorauswahl", stagedSpecOf(scratch0, "Prioritaet") === undefined && isDefaultSpec(undefined));

  // placing takes the preselection along
  const onCols = placeWithStaged(base, "Prioritaet", "columns", undefined, eingang, spec);
  check(
    "Platzieren in Columns nimmt die gewählten Mitglieder mit",
    !isRefusal(onCols) && onCols.columns.some((c) => c.dim === "Prioritaet") && dimSpec(onCols, "Prioritaet").mode === "members" && hasKritisch(dimSpec(onCols, "Prioritaet").members),
  );
  const onPages = placeWithStaged(base, "Prioritaet", "pages", undefined, eingang, spec);
  check(
    "Platzieren in Page filters macht daraus die Seitenauswahl",
    !isRefusal(onPages) && (onPages.pages ?? []).includes("Prioritaet") && pageSelection(onPages, "Prioritaet").length === 1 && dimSpec(onPages, "Prioritaet").mode === "all",
  );
  const plain = placeWithStaged(base, "Prioritaet", "rows", undefined, eingang, undefined);
  const plainRef = placeDimension(base, "Prioritaet", "rows", undefined, eingang);
  check("Platzieren ohne Vorauswahl entspricht placeDimension", !isRefusal(plain) && !isRefusal(plainRef) && JSON.stringify(plain) === JSON.stringify(plainRef));
  if (!isRefusal(onCols) && !isRefusal(onPages)) {
    check("Platzierte Vorauswahl ist ausführbar (Columns)", queryCubeErrors(analysisToMdx({ cube: "eingang", chart: "table", query: onCols })) === null);
    check("Seitenauswahl filtert das Ergebnis", resultOf(onPages) !== resultOf(base));
  }

  // removing keeps the selection as preselection
  if (!isRefusal(onCols)) {
    const back = specToStage(onCols.dimensions["Prioritaet"], "columns");
    check("Entfernen aus Columns behält die Auswahl als Vorauswahl", back?.mode === "members" && hasKritisch(back.members));
    const removed = removeDimension(onCols, "Prioritaet", "columns", eingang);
    check("Nach dem Entfernen ist das Ergebnis wie vorher", !isRefusal(removed) && resultOf(removed) === resultOf(base));
  }
  if (!isRefusal(onPages)) {
    const back = specToStage(onPages.dimensions["Prioritaet"], "pages");
    check("Entfernen aus Page filters macht die Seitenauswahl zur Vorauswahl", back?.mode === "members" && back.members?.length === 1 && back.page === undefined);
  }
  check("Leere Spec ergibt keine Vorauswahl", specToStage({ mode: "all" }, "rows") === undefined && specToStage(undefined, "rows") === undefined);

  // a preselection without members keeps the zone default and brings bookmarks along
  const bm: DimensionSpec = { mode: "all", bookmarks: [{ t: "m", k: "Hoch" }] };
  const withBm = placeWithStaged(base, "Prioritaet", "rows", undefined, eingang, bm);
  check(
    "Vorauswahl ohne Mitglieder: Standard der Zone, Bookmarks bleiben",
    !isRefusal(withBm) && !isRefusal(plainRef) && dimSpec(withBm, "Prioritaet").mode === dimSpec(plainRef, "Prioritaet").mode && dimSpec(withBm, "Prioritaet").bookmarks?.length === 1,
  );

  // labels of the builder are English in both locales; no internal names are visible
  const rootDir = join(__dirname, "..");
  const de = (JSON.parse(readFileSync(join(rootDir, "messages", "de.json"), "utf8")) as { reportBuilder: Record<string, Record<string, string>> }).reportBuilder;
  const en = (JSON.parse(readFileSync(join(rootDir, "messages", "en.json"), "utf8")) as { reportBuilder: Record<string, Record<string, string>> }).reportBuilder;
  const labels: [string, string, string][] = [
    ["zones", "dimensions", "Dimensions"],
    ["zones", "pageFilters", "Page filters"],
    ["zones", "rows", "Rows"],
    ["zones", "columns", "Columns"],
    ["card", "selectIndividual", "Select individual members"],
    ["card", "allLevelMembers", "All hierarchy level members"],
    ["card", "drillIntoOrExpand", "Drill into or expand"],
    ["card", "searchAndBookmark", "Search and bookmark"],
    ["card", "defineCalculatedMember", "Define new calculated member"],
    ["placement", "remove", "Remove"],
    ["timeFilter", "button", "Filter time"],
  ];
  const wrong = labels.filter(([ns, k, v]) => de[ns]?.[k] !== v || en[ns]?.[k] !== v).map(([ns, k]) => `${ns}.${k}`);
  check("Bezeichnungen im Baukasten sind in de und en englisch", wrong.length === 0, wrong.join(", "));
  const visible = eingang.logicalDimensions?.flatMap((d) => d.hierarchies.map((h) => h.label)) ?? [];
  const leaks = [...visible, ...Object.values(de).flatMap((o) => Object.values(o))].filter((v) => typeof v === "string" && (v.includes("(v1)") || v.includes("legacy_week")));
  check("Kein sichtbarer Text enthält „(v1)“ oder legacy_week", leaks.length === 0, leaks.join(", "));
}

console.log(`\nErgebnis: ${passed} bestanden, ${failed} fehlgeschlagen`);
process.exit(failed ? 1 : 0);
