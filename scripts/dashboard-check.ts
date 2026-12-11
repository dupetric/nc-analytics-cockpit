import { browse, countLabel, matches, spaceNameError, spaceOf } from "../src/lib/dashboard/browse";
import {
  assignGridRows,
  GRID_METRICS,
  gridColWidth,
  insertInPackedLayout,
  moveInPackedLayout,
  overlaps,
  packTilesPx,
  readingOrder,
  rectsOverlap,
  reflowForWidth,
  resizeInPackedLayout,
  tileHeightPx,
  tileMinPxW,
  type PackedTile,
  type Placed,
  type TileWidthHint,
} from "../src/lib/dashboard/grid";

/**
 * `npm run dashboard:check` – what the Dashboards page shows where: spaces
 * (folders for dashboards), the overview and the content of one space.
 */

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) console.log(`ok    ${name}`);
  else {
    failed++;
    console.error(`FEHLER ${name}${detail ? ` – ${detail}` : ""}`);
  }
}

const spaces = [
  { id: "support1", name: "Support" },
  { id: "billing1", name: "Abrechnung" },
  { id: "empty001", name: "Leer" },
];
const dashboards = [
  { slug: "a", space: "support1" },
  { slug: "b", space: "support1" },
  { slug: "c", space: "billing1" },
  { slug: "d" },
  // its space was deleted: the dashboard must not disappear
  { slug: "e", space: "gone0001" },
];
const slugs = (list: { slug: string }[]) => list.map((d) => d.slug).join(",");

console.log("Spaces: Übersicht und Inhalt");
{
  const top = browse(dashboards, spaces, null);
  check("Übersicht: Spaces nach Namen sortiert, mit Anzahl", top.spaces.map((s) => `${s.name}=${s.count}`).join(",") === "Abrechnung=1,Leer=0,Support=2", top.spaces.map((s) => `${s.name}=${s.count}`).join(","));
  check("Übersicht: nur Dashboards ohne Space", slugs(top.dashboards) === "d,e", slugs(top.dashboards));
  check("ein Dashboard, dessen Space es nicht mehr gibt, liegt in der Übersicht", spaceOf({ space: "gone0001" }, spaces) === null);

  const support = browse(dashboards, spaces, "support1");
  check("im Space: nur seine Dashboards", slugs(support.dashboards) === "a,b", slugs(support.dashboards));
  check("im Space: keine Spaces (nicht verschachtelt)", support.spaces.length === 0);
  check("leerer Space", browse(dashboards, spaces, "empty001").dashboards.length === 0);

  // every dashboard is shown exactly once: in the overview or in one space
  const seen = [top, ...spaces.map((s) => browse(dashboards, spaces, s.id))].flatMap((l) => l.dashboards.map((d) => d.slug)).sort();
  check("jedes Dashboard erscheint genau einmal", seen.join(",") === "a,b,c,d,e", seen.join(","));
  const counted = top.spaces.reduce((n, s) => n + s.count, 0) + top.dashboards.length;
  check("Anzahl in den Spaces + Übersicht = alle Dashboards", counted === dashboards.length, String(counted));

  // moving: into a space, out again
  const moved = dashboards.map((d) => (d.slug === "d" ? { ...d, space: "billing1" } : d));
  check("verschieben in einen Space", slugs(browse(moved, spaces, "billing1").dashboards) === "c,d" && slugs(browse(moved, spaces, null).dashboards) === "e");
  const out = moved.map((d) => (d.slug === "a" ? { slug: d.slug } : d));
  check("herausnehmen aus einem Space", slugs(browse(out, spaces, null).dashboards) === "a,e" && slugs(browse(out, spaces, "support1").dashboards) === "b");

  // deleting a space: its dashboards are back in the overview
  const fewer = spaces.filter((s) => s.id !== "support1");
  check("Space gelöscht: seine Dashboards liegen in der Übersicht", slugs(browse(dashboards, fewer, null).dashboards) === "a,b,d,e", slugs(browse(dashboards, fewer, null).dashboards));
  check("ohne Spaces: alles in der Übersicht", slugs(browse(dashboards, [], null).dashboards) === "a,b,c,d,e" && browse(dashboards, [], null).spaces.length === 0);
}

console.log("\nSpaces: Namen");
{
  check("leerer Name wird abgelehnt", spaceNameError("   ", spaces) !== null);
  check("zu langer Name wird abgelehnt", spaceNameError("x".repeat(81), spaces) !== null);
  check("80 Zeichen sind erlaubt", spaceNameError("x".repeat(80), spaces) === null);
  check("doppelter Name wird abgelehnt (Groß-/Kleinschreibung egal)", spaceNameError(" support ", spaces) !== null, spaceNameError(" support ", spaces) ?? "");
  check("umbenennen auf den eigenen Namen ist erlaubt", spaceNameError("Support", spaces, "support1") === null);
  check("umbenennen auf den Namen eines anderen Space wird abgelehnt", spaceNameError("Abrechnung", spaces, "support1") !== null);
  check("neuer Name ist erlaubt", spaceNameError("Vertrieb", spaces) === null);
  check("Anzahl: Einzahl und Mehrzahl", countLabel(1, "Dashboard", "Dashboards") === "1 Dashboard" && countLabel(0, "Dashboard", "Dashboards") === "0 Dashboards" && countLabel(3, "Space", "Spaces") === "3 Spaces");
}

console.log("\nSuche");
{
  check("nichts eingegeben: alles passt", matches("", "Support") && matches("   ", undefined));
  check("Groß-/Kleinschreibung egal", matches("supp", "Wochenstart Support"));
  check("einer von mehreren Texten reicht", matches("user", "Test", "", "User") && matches("woche", undefined, "Wochenstart"));
  check("kein Treffer", !matches("xyz", "Test", "Support", undefined));
  check("Umlaute", matches("ÜBER", "Überblick"));
}

// ── Startseiten-Raster: Inhaltsbasierte Höhen & spaltenweises Packen ─────────

const GAP = GRID_METRICS.gap; // 12 px
const COL_W = 100; // 12 * 100 + 11 * 12 = 1332 px Gesamtbreite

function hasAnyRectOverlap(tiles: readonly PackedTile[]): boolean {
  for (let i = 0; i < tiles.length; i++) {
    for (let j = i + 1; j < tiles.length; j++) {
      if (rectsOverlap(tiles[i], tiles[j])) return true;
    }
  }
  return false;
}

function hasAnyGridOverlap(tiles: readonly Placed[]): boolean {
  for (let i = 0; i < tiles.length; i++) {
    for (let j = i + 1; j < tiles.length; j++) {
      if (overlaps(tiles[i], tiles[j])) return true;
    }
  }
  return false;
}

/** Every tile with top > 0 must sit exactly GAP px below its lowest column-overlapping predecessor. */
function everyTopTouchesByGap(tiles: readonly PackedTile[]): boolean {
  for (const t of tiles) {
    if (t.top === 0) continue;
    const above = tiles.filter(
      (o) => o.id !== t.id && o.x < t.x + t.w && t.x < o.x + o.w && o.top + o.height <= t.top,
    );
    if (above.length === 0) return false;
    const lowestBottom = Math.max(...above.map((o) => o.top + o.height));
    if (t.top - lowestBottom !== GAP) return false;
  }
  return true;
}

function byId(tiles: readonly PackedTile[], id: string): PackedTile {
  const found = tiles.find((t) => t.id === id);
  if (!found) throw new Error(`Tile ${id} nicht gefunden`);
  return found;
}

console.log("\nStartseiten-Raster: gemessenes 2-Spalten-Layout (912 / 300 / 110 / 480 / 744)");
{
  const measuredLayout: Placed[] = [
    { id: "wlage", report: "@lage", x: 0, y: 0, w: 6, h: 11 },
    { id: "whandlung", report: "@handlung", x: 6, y: 0, w: 6, h: 5 },
    { id: "wqueues", report: "@queues", x: 6, y: 5, w: 6, h: 3 },
    { id: "wfluss", report: "@fluss", x: 6, y: 8, w: 6, h: 7 },
    { id: "wteam", report: "@team", x: 0, y: 15, w: 12, h: 9 },
  ];
  const heights = new Map<string, number>([
    ["wlage", 912],
    ["whandlung", 300],
    ["wqueues", 110],
    ["wfluss", 480],
    ["wteam", 744],
  ]);

  const packed = packTilesPx(measuredLayout, heights, COL_W);
  const lage = byId(packed.tiles, "wlage");
  const handlung = byId(packed.tiles, "whandlung");
  const queues = byId(packed.tiles, "wqueues");
  const fluss = byId(packed.tiles, "wfluss");
  const team = byId(packed.tiles, "wteam");

  check("Aktuelle Lage links oben, volle Inhaltshöhe 912", lage.left === 0 && lage.top === 0 && lage.width === 660 && lage.height === 912);
  check("Handlungsbedarf rechts oben, Inhaltshöhe 300 ohne Totraum", handlung.left === 672 && handlung.top === 0 && handlung.width === 660 && handlung.height === 300);
  check("waagrechter Abstand zwischen den Spalten ist exakt GAP (12 px)", handlung.left - (lage.left + lage.width) === 12);
  check("Queues sitzt exakt 12 px unter Handlungsbedarf (top=312)", queues.left === 672 && queues.top === 312 && queues.height === 110 && queues.top - (handlung.top + handlung.height) === 12);
  check("Ticketfluss sitzt exakt 12 px unter Queues (top=434)", fluss.left === 672 && fluss.top === 434 && fluss.height === 480 && fluss.top - (queues.top + queues.height) === 12);
  check("Teamstatistik sitzt exakt 12 px unter der längeren Spalte (top=926)", team.left === 0 && team.width === 1332 && team.top === 926 && team.height === 744 && team.top - (fluss.top + fluss.height) === 12);
  check("Gesamthöhe entspricht Unterkante Teamstatistik (1670 px)", packed.height === 1670, String(packed.height));
  check("keine Überlappung und alle Nachbarabstände = GAP", !hasAnyRectOverlap(packed.tiles) && everyTopTouchesByGap(packed.tiles));
}

console.log("\nStartseiten-Raster: gespeichertes Nutzer-Layout (alle fünf Widgets w=12)");
{
  const fullWidthLayout: Placed[] = [
    { id: "wlage", report: "@lage", x: 0, y: 0, w: 12, h: 9 },
    { id: "whandlung", report: "@handlung", x: 0, y: 9, w: 12, h: 4 },
    { id: "wqueues", report: "@queues", x: 0, y: 13, w: 12, h: 3 },
    { id: "wfluss", report: "@fluss", x: 0, y: 16, w: 12, h: 7 },
    { id: "wteam", report: "@team", x: 0, y: 23, w: 12, h: 9 },
  ];
  const heights = new Map<string, number>([
    ["wlage", 620],
    ["whandlung", 280],
    ["wqueues", 110],
    ["wfluss", 480],
    ["wteam", 744],
  ]);

  const reflowed = reflowForWidth(fullWidthLayout, new Map(), COL_W);
  check("reflowForWidth lässt w=12-Layout bei Desktop-Breite unberührt", reflowed === fullWidthLayout);

  const packed = packTilesPx(fullWidthLayout, heights, COL_W);
  const tops = packed.tiles.map((t) => t.top);
  const gaps = packed.tiles.slice(1).map((t, i) => t.top - (packed.tiles[i].top + packed.tiles[i].height));
  check("alle fünf Widgets bleiben einspaltig (x=0, w=12)", packed.tiles.every((t) => t.x === 0 && t.w === 12 && t.width === 1332));
  check("exakte Positionen untereinander (0, 632, 924, 1046, 1538)", tops.join(",") === "0,632,924,1046,1538", tops.join(","));
  check("jeder senkrechte Abstand ist exakt 12 px", gaps.every((g) => g === 12), gaps.join(","));
  check("Gesamthöhe 2282 px", packed.height === 2282, String(packed.height));
}

console.log("\nStartseiten-Raster: Handlungsbedarf mit 0, 1 und 12 Meldungen");
{
  const layout: Placed[] = [
    { id: "wlage", report: "@lage", x: 0, y: 0, w: 6, h: 11 },
    { id: "whandlung", report: "@handlung", x: 6, y: 0, w: 6, h: 5 },
    { id: "wqueues", report: "@queues", x: 6, y: 5, w: 6, h: 3 },
    { id: "wfluss", report: "@fluss", x: 6, y: 8, w: 6, h: 7 },
    { id: "wteam", report: "@team", x: 0, y: 15, w: 12, h: 9 },
  ];
  const run = (handlungH: number) =>
    packTilesPx(
      layout,
      new Map([
        ["wlage", 912],
        ["whandlung", handlungH],
        ["wqueues", 110],
        ["wfluss", 480],
        ["wteam", 744],
      ]),
      COL_W,
    );

  const zero = run(130);
  check("0 Meldungen (130 px): Nachbarn rücken hoch, Team richtet sich an linker Spalte aus", byId(zero.tiles, "wqueues").top === 142 && byId(zero.tiles, "wfluss").top === 264 && byId(zero.tiles, "wteam").top === 924 && zero.height === 1668);

  const one = run(220);
  check("1 Meldung (220 px): Queues=232, Fluss=354, Team bleibt bei 924", byId(one.tiles, "wqueues").top === 232 && byId(one.tiles, "wfluss").top === 354 && byId(one.tiles, "wteam").top === 924 && one.height === 1668);

  const twelve = run(1180);
  check("12 Meldungen (1180 px): Queues=1192, Fluss=1314, Team wandert auf 1806", byId(twelve.tiles, "wqueues").top === 1192 && byId(twelve.tiles, "wfluss").top === 1314 && byId(twelve.tiles, "wteam").top === 1806 && twelve.height === 2550);

  const shrunkAgain = run(130);
  check("Schrumpfen von 12 zurück auf 0 Meldungen liefert identische Positionen", shrunkAgain.height === zero.height && byId(shrunkAgain.tiles, "wqueues").top === 142 && byId(shrunkAgain.tiles, "wteam").top === 924);
}

console.log("\nStartseiten-Raster: volle Breite zwischen zwei zweispaltigen Blöcken");
{
  const layout: Placed[] = [
    { id: "t1", report: "@lage", x: 0, y: 0, w: 6, h: 4 },
    { id: "t2", report: "@handlung", x: 6, y: 0, w: 6, h: 4 },
    { id: "mid", report: "@team", x: 0, y: 6, w: 12, h: 4 },
    { id: "b1", report: "@queues", x: 0, y: 10, w: 6, h: 4 },
    { id: "b2", report: "@fluss", x: 6, y: 10, w: 6, h: 4 },
  ];
  const heights = new Map([
    ["t1", 300],
    ["t2", 500],
    ["mid", 200],
    ["b1", 180],
    ["b2", 420],
  ]);
  const packed = packTilesPx(layout, heights, COL_W);
  check("Mittel-Widget beginnt 12 px unter dem längeren oberen Block (512)", byId(packed.tiles, "mid").top === 512);
  check("unterer Block links springt nicht über Mittel-Widget (beide top=724)", byId(packed.tiles, "b1").top === 724 && byId(packed.tiles, "b2").top === 724);
  check("Gesamthöhe 1144 px, keine Überlappung", packed.height === 1144 && !hasAnyRectOverlap(packed.tiles) && everyTopTouchesByGap(packed.tiles));
}

console.log("\nStartseiten-Raster: drei Spalten, gemischte Breiten und linkes Loch");
{
  // Drei Spalten (w=4)
  const threeCols: Placed[] = [
    { id: "a1", report: "@lage", x: 0, y: 0, w: 4, h: 4 },
    { id: "b1", report: "@handlung", x: 4, y: 0, w: 4, h: 4 },
    { id: "c1", report: "@queues", x: 8, y: 0, w: 4, h: 4 },
    { id: "a2", report: "@fluss", x: 0, y: 4, w: 4, h: 4 },
    { id: "b2", report: "@team", x: 4, y: 4, w: 4, h: 4 },
  ];
  const threePacked = packTilesPx(
    threeCols,
    new Map([
      ["a1", 200],
      ["b1", 120],
      ["c1", 250],
      ["a2", 150],
      ["b2", 300],
    ]),
    COL_W,
  );
  check("3 Spalten: waagrechte Abstände exakt 12 px", byId(threePacked.tiles, "b1").left - (byId(threePacked.tiles, "a1").left + byId(threePacked.tiles, "a1").width) === 12 && byId(threePacked.tiles, "c1").left - (byId(threePacked.tiles, "b1").left + byId(threePacked.tiles, "b1").width) === 12);
  check("3 Spalten: jede Spalte packt eigenständig (a2=212, b2=132, H=432)", byId(threePacked.tiles, "a2").top === 212 && byId(threePacked.tiles, "b2").top === 132 && threePacked.height === 432 && !hasAnyRectOverlap(threePacked.tiles));

  // Gemischte Breiten (w=8 + w=4)
  const mixed: Placed[] = [
    { id: "wide1", report: "@lage", x: 0, y: 0, w: 8, h: 4 },
    { id: "side1", report: "@handlung", x: 8, y: 0, w: 4, h: 4 },
    { id: "side2", report: "@queues", x: 8, y: 2, w: 4, h: 4 },
    { id: "under", report: "@fluss", x: 0, y: 4, w: 8, h: 4 },
  ];
  const mixedPacked = packTilesPx(
    mixed,
    new Map([
      ["wide1", 260],
      ["side1", 120],
      ["side2", 200],
      ["under", 180],
    ]),
    COL_W,
  );
  check("gemischte Breiten (8+4): waagrechter Abstand 12 px", byId(mixedPacked.tiles, "side1").left === 896 && byId(mixedPacked.tiles, "wide1").width === 884);
  check("gemischte Breiten (8+4): beide Spalten unabhängig lückenlos (side2=132, under=272, H=452)", byId(mixedPacked.tiles, "side2").top === 132 && byId(mixedPacked.tiles, "under").top === 272 && mixedPacked.height === 452 && !hasAnyRectOverlap(mixedPacked.tiles));

  // Tile mit x so, dass links ein Loch bleibt (x=6, w=6)
  const holeLeft: Placed[] = [
    { id: "r1", report: "@handlung", x: 6, y: 0, w: 6, h: 4 },
    { id: "r2", report: "@queues", x: 6, y: 4, w: 6, h: 4 },
    { id: "bot", report: "@team", x: 0, y: 8, w: 12, h: 4 },
  ];
  const holePacked = packTilesPx(
    holeLeft,
    new Map([
      ["r1", 200],
      ["r2", 110],
      ["bot", 300],
    ]),
    COL_W,
  );
  check("linkes Loch bleibt erhalten (x=6 unverändert, left=672)", byId(holePacked.tiles, "r1").x === 6 && byId(holePacked.tiles, "r1").left === 672 && byId(holePacked.tiles, "r2").x === 6 && byId(holePacked.tiles, "r2").top === 212);
  check("volle Breite darunter schließt exakt mit 12 px an (top=334)", byId(holePacked.tiles, "bot").top === 334 && holePacked.height === 634 && !hasAnyRectOverlap(holePacked.tiles));
}

console.log("\nStartseiten-Raster: Mischung aus Widgets und Report-Tiles mit fester Höhe");
{
  const mixedKind: Placed[] = [
    { id: "w1", report: "@handlung", x: 0, y: 0, w: 6, h: 5 },
    { id: "r1", report: "offene-tickets", x: 6, y: 0, w: 6, h: 4 },
    { id: "r2", report: "reopen-quote", x: 0, y: 5, w: 6, h: 3 },
    { id: "w2", report: "@queues", x: 6, y: 4, w: 6, h: 4 },
    { id: "w3", report: "@team", x: 0, y: 9, w: 12, h: 7 },
  ];
  // Report-Tile r1 bekommt bewusst einen falschen Messwert: darf ihn nicht verwenden
  const heights = new Map<string, number>([
    ["w1", 180],
    ["r1", 999],
    ["w2", 110],
    // w3 ungemessen -> fällt auf tileHeightPx(7) = 576 zurück
  ]);
  const packed = packTilesPx(mixedKind, heights, COL_W);
  check("Widget w1 nutzt gemessene Inhaltshöhe (180 px, autoHeight=true)", byId(packed.tiles, "w1").height === 180 && byId(packed.tiles, "w1").autoHeight);
  check("Report r1 behält feste Rasterhöhe (h=4 -> 324 px, autoHeight=false)", byId(packed.tiles, "r1").height === tileHeightPx(4) && byId(packed.tiles, "r1").height === 324 && !byId(packed.tiles, "r1").autoHeight);
  check("Report r2 rückt 12 px unter Widget w1 (top=192, height=240)", byId(packed.tiles, "r2").top === 192 && byId(packed.tiles, "r2").height === 240);
  check("Widget w2 rückt 12 px unter Report r1 (top=336, height=110)", byId(packed.tiles, "w2").top === 336 && byId(packed.tiles, "w2").height === 110);
  check("ungemessenes Widget w3 fällt auf Starthöhe 576 zurück (top=458, H=1034)", byId(packed.tiles, "w3").top === 458 && byId(packed.tiles, "w3").height === 576 && packed.height === 1034);
}

console.log("\nStartseiten-Raster: Ränder (leer, 1 Tile, 20 Tiles), Stabilität & Idempotenz");
{
  const empty = packTilesPx([], new Map(), COL_W);
  check("leere Startseite -> 0 Tiles, Höhe 0", empty.tiles.length === 0 && empty.height === 0);

  const single = packTilesPx([{ id: "solo", report: "@lage", x: 0, y: 5, w: 6, h: 4 }], new Map([["solo", 400]]), COL_W);
  check("einzelnes Tile steigt auf top=0 mit eigener Höhe 400", single.tiles.length === 1 && single.tiles[0].top === 0 && single.tiles[0].height === 400 && single.height === 400);

  const widgetRefs = ["@lage", "@handlung", "@queues", "@fluss", "@team"] as const;
  const twenty: Placed[] = Array.from({ length: 20 }, (_, i) => {
    const isFull = i % 5 === 4;
    const w = isFull ? 12 : i % 3 === 0 ? 4 : i % 3 === 1 ? 8 : 6;
    const x = isFull ? 0 : i % 3 === 0 ? 0 : i % 3 === 1 ? 4 : 6;
    const report = i % 2 === 0 ? widgetRefs[i % widgetRefs.length] : `report-${i}`;
    return { id: `t${String(i).padStart(3, "0")}`, report, x, y: i * 3, w, h: 3 + (i % 4) };
  });
  const twentyH = new Map<string, number>(twenty.map((t, i) => [t.id, 110 + ((i * 73) % 420)]));
  const packed20a = packTilesPx(twenty, twentyH, COL_W);
  const packed20b = packTilesPx(twenty, twentyH, COL_W);
  const repackedDirect = packTilesPx(packed20a.tiles, twentyH, COL_W);
  const byVisualTop = [...packed20a.tiles].sort((a, b) => a.top - b.top || a.x - b.x);
  const repackedViaGrid = packTilesPx(assignGridRows(byVisualTop), twentyH, COL_W);

  const sig = (list: readonly PackedTile[]) =>
    [...list]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((t) => `${t.id}:${t.left},${t.top},${t.width},${t.height}`)
      .join("|");
  check("20 Tiles: keine Überlappung und alle Nachbarn exakt GAP", packed20a.tiles.length === 20 && !hasAnyRectOverlap(packed20a.tiles) && everyTopTouchesByGap(packed20a.tiles));
  check("Stabilität: gleiche Eingabe liefert identische Ausgabe", sig(packed20a.tiles) === sig(packed20b.tiles) && packed20a.height === packed20b.height);
  check("Idempotenz: Packen zweimal direkt angewendet ändert nichts", sig(packed20a.tiles) === sig(repackedDirect.tiles) && packed20a.height === repackedDirect.height);
  check("Idempotenz: erneutes Packen nach Umrechnung in Rasterzeilen ändert nichts", sig(packed20a.tiles) === sig(repackedViaGrid.tiles) && packed20a.height === repackedViaGrid.height);
}

console.log("\nStartseiten-Raster: Bearbeiten-Modus (Verschieben, Breite ändern, Einfügen)");
{
  const base: Placed[] = [
    { id: "wlage", report: "@lage", x: 0, y: 0, w: 6, h: 11 },
    { id: "whandlung", report: "@handlung", x: 6, y: 0, w: 6, h: 5 },
    { id: "wqueues", report: "@queues", x: 6, y: 5, w: 6, h: 3 },
    { id: "wfluss", report: "@fluss", x: 6, y: 8, w: 6, h: 7 },
    { id: "wteam", report: "@team", x: 0, y: 15, w: 12, h: 9 },
  ];
  const heights = new Map([
    ["wlage", 912],
    ["whandlung", 300],
    ["wqueues", 110],
    ["wfluss", 480],
    ["wteam", 744],
  ]);

  // Fluss (top=434) hochziehen über Queues (mid=367)
  const swappedUp = moveInPackedLayout(base, heights, COL_W, "wfluss", 6, 314, -120);
  const packedSwapped = packTilesPx(swappedUp, heights, COL_W);
  check("Hochziehen von Fluss über Queues tauscht Reihenfolge lückenlos", byId(packedSwapped.tiles, "wfluss").top === 312 && byId(packedSwapped.tiles, "wqueues").top === 804 && !hasAnyGridOverlap(swappedUp));

  // Queues (top=312, H=110) nach unten über Fluss (mid=674) ziehen -> bottom=700 > 674
  const swappedDown = moveInPackedLayout(base, heights, COL_W, "wqueues", 6, 590, 278);
  const packedSwappedDown = packTilesPx(swappedDown, heights, COL_W);
  check("Runterziehen von Queues unter Fluss tauscht Reihenfolge lückenlos", byId(packedSwappedDown.tiles, "wfluss").top === 312 && byId(packedSwappedDown.tiles, "wqueues").top === 804 && !hasAnyGridOverlap(swappedDown));

  // Handlungsbedarf in die linke Spalte unter Aktuelle Lage (mid=456) ziehen
  const movedLeft = moveInPackedLayout(base, heights, COL_W, "whandlung", 0, 500, 500);
  const packedMovedLeft = packTilesPx(movedLeft, heights, COL_W);
  check("Spaltenwechsel: Handlungsbedarf links unter Aktuelle Lage, rechte Spalte rückt hoch", byId(packedMovedLeft.tiles, "whandlung").x === 0 && byId(packedMovedLeft.tiles, "whandlung").top === 924 && byId(packedMovedLeft.tiles, "wqueues").top === 0 && byId(packedMovedLeft.tiles, "wfluss").top === 122 && !hasAnyGridOverlap(movedLeft));

  // Team (top=926) ganz nach oben ziehen
  const teamTop = moveInPackedLayout(base, heights, COL_W, "wteam", 0, 0, -926);
  const packedTeamTop = packTilesPx(teamTop, heights, COL_W);
  check("Teamstatistik ganz nach oben ziehen setzt sie auf top=0, Rest folgt mit 12 px", byId(packedTeamTop.tiles, "wteam").top === 0 && byId(packedTeamTop.tiles, "wlage").top === 756 && byId(packedTeamTop.tiles, "whandlung").top === 756 && !hasAnyGridOverlap(teamTop));

  // Breite ändern: Widget ändert nur w (nicht h), Report ändert w und h (max h=24)
  const widenedWidget = resizeInPackedLayout(base, "wlage", 12, 20);
  check("Widget-Resize ändert nur w (h bleibt unangetastet) und hält Raster überlappungsfrei", widenedWidget.find((t) => t.id === "wlage")?.w === 12 && widenedWidget.find((t) => t.id === "wlage")?.h === 11 && !hasAnyGridOverlap(widenedWidget));

  const withReport: Placed[] = [...base, { id: "rep1", report: "offene-tickets", x: 0, y: 24, w: 6, h: 4 }];
  const resizedReport = resizeInPackedLayout(withReport, "rep1", 8, 30);
  check("Report-Resize ändert w und h (8×24 gedeckelt)", resizedReport.find((t) => t.id === "rep1")?.w === 8 && resizedReport.find((t) => t.id === "rep1")?.h === 24 && !hasAnyGridOverlap(resizedReport));

  // Einfügen per Drag aus Seitenleiste in rechte Spalte zwischen Handlungsbedarf und Queues
  const inserted = insertInPackedLayout(base, heights, COL_W, { id: "new1", report: "monatsbericht", x: 6, y: 0, w: 6, h: 4 }, 310);
  const packedInserted = packTilesPx(inserted, heights, COL_W);
  check("Drag aus Seitenleiste fügt Kachel exakt zwischen Handlungsbedarf (300) und Queues ein", byId(packedInserted.tiles, "new1").top === 312 && byId(packedInserted.tiles, "wqueues").top === 648 && !hasAnyRectOverlap(packedInserted.tiles));
}

console.log("\nStartseiten-Raster: schmale Breite (Lesereihenfolge) und Zwischenbreiten (760–1100 px)");
{
  const scrambled: Placed[] = [
    { id: "wteam", report: "@team", x: 0, y: 15, w: 12, h: 9 },
    { id: "wfluss", report: "@fluss", x: 6, y: 8, w: 6, h: 7 },
    { id: "whandlung", report: "@handlung", x: 6, y: 0, w: 6, h: 5 },
    { id: "wlage", report: "@lage", x: 0, y: 0, w: 6, h: 11 },
    { id: "wqueues", report: "@queues", x: 6, y: 5, w: 6, h: 3 },
  ];
  const order = readingOrder(scrambled).map((t) => t.id).join(",");
  check("schmale Breite: Lesereihenfolge von oben nach unten, links nach rechts", order === "wlage,whandlung,wqueues,wfluss,wteam", order);

  // Zwischenbreiten: 3 Spalten (w=4) bei 900 px Viewport (Grid ~836 px) -> kein Tile schmaler als minPxW
  const threeTight: Placed[] = [
    { id: "wlage", report: "@lage", x: 0, y: 0, w: 4, h: 4 },
    { id: "whandlung", report: "@handlung", x: 4, y: 0, w: 4, h: 4 },
    { id: "wfluss", report: "@fluss", x: 8, y: 0, w: 4, h: 5 },
    { id: "wteam", report: "@team", x: 0, y: 5, w: 6, h: 7 },
  ];
  const hints = new Map<string, TileWidthHint>();
  for (const vpGridW of [836, 1036]) {
    const cw = gridColWidth(vpGridW);
    const reflowed = reflowForWidth(threeTight, hints, cw);
    const packed = packTilesPx(
      reflowed,
      new Map([
        ["wlage", 600],
        ["whandlung", 240],
        ["wfluss", 440],
        ["wteam", 700],
      ]),
      cw,
    );
    const allReadable = packed.tiles.every((t) => t.width + 0.5 >= Math.min(vpGridW, tileMinPxW(t, hints.get(t.id))));
    check(`Zwischenbreite (Grid ${vpGridW} px): keine Kachel unter Mindestbreite & lückenlos`, allReadable && !hasAnyRectOverlap(packed.tiles) && everyTopTouchesByGap(packed.tiles));
  }
}

console.log(failed ? `\n${failed} CHECK(S) FEHLGESCHLAGEN` : "\nAlle Checks bestanden.");
process.exit(failed ? 1 : 0);
