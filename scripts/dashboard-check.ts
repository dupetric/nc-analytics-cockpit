import { browse, countLabel, matches, spaceNameError, spaceOf } from "../src/lib/dashboard/browse";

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

console.log(failed ? `\n${failed} CHECK(S) FEHLGESCHLAGEN` : "\nAlle Checks bestanden.");
process.exit(failed ? 1 : 0);
