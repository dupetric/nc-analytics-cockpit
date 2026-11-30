// Zeit-Hierarchie: kurze Sanity-Checks der neuen Ebenen (Jahr, Tag)
import { CUBES } from "../src/lib/cube/cubes";
import { BUILTIN_DEFINITIONS } from "../src/lib/cube/builtin";
import { dayLabel, sampleRows } from "../src/lib/cube/dataset";
import { daysFromRows, factsFromRows, timeHierarchies } from "../src/lib/cube/definition";
import { dimensionMembers } from "../src/lib/cube/engine";

function check(name: string, ok: boolean, extra = "") {
  console.log(`${ok ? "ok  " : "FAIL"} – ${name}${extra ? ` (${extra})` : ""}`);
  if (!ok) process.exitCode = 1;
}

function main(): void {
  // ── Schema: levels am Kopf der Gruppe, Reihenfolge grob → fein ────────────
  const eingang = CUBES.find((c) => c.id === "eingang")!;
  const head = eingang.dimensions.find((d) => d.levels?.length);
  check("eingang: Kopf der Zeit-Gruppe ist Jahr", head?.key === "Jahr", head?.key);
  check(
    "eingang: levels = Jahr, Monat, Zeit, Tag, Wochentag",
    JSON.stringify(head?.levels?.map((l) => l.key)) === JSON.stringify(["Jahr", "Monat", "Zeit", "Tag", "Wochentag"]),
    head?.levels?.map((l) => l.key).join(" > "),
  );
  check("eingang: nur der Kopf hat levels", eingang.dimensions.filter((d) => d.levels).length === 1);
  check("eingang: Jahr/Tag existieren als Dimensionen", ["Jahr", "Tag"].every((k) => eingang.dimensions.some((d) => d.key === k)));

  const mitarbeiter = CUBES.find((c) => c.id === "mitarbeiter")!;
  const mHead = mitarbeiter.dimensions.find((d) => d.levels?.length);
  check(
    "mitarbeiter (timeParts Zeit+Monat): Kopf Monat, levels = Monat > Zeit",
    mHead?.key === "Monat" && JSON.stringify(mHead?.levels?.map((l) => l.key)) === JSON.stringify(["Monat", "Zeit"]),
    mHead ? `${mHead.key}: ${mHead.levels?.map((l) => l.key).join(" > ")}` : "keine levels",
  );
  check("mitarbeiter: kein Jahr/Tag", !mitarbeiter.dimensions.some((d) => d.key === "Jahr" || d.key === "Tag"));

  // ── Daten: Facts der neuen Ebenen ─────────────────────────────────────────
  const def = BUILTIN_DEFINITIONS.find((d) => d.id === "eingang")!;
  const rows = sampleRows();
  const facts = factsFromRows(def, rows, ["technical"]);
  const f0 = facts.find((f) => f.dims["Jahr"])!;
  check("Fact: Jahr = YYYY", /^\d{4}$/.test(f0.dims["Jahr"] ?? ""), f0.dims["Jahr"]);
  check("Fact: Tag = deutsches Datum", /^\d{1,2}\. [A-ZÄ][a-zä]{2}\. \d{4}$/.test(f0.dims["Tag"] ?? ""), f0.dims["Tag"]);

  // ── Hierarchien: pro Ebene ────────────────────────────────────────────────
  const days = daysFromRows(def, rows, ["technical"]);
  const h = timeHierarchies(days, ["Jahr", "Monat", "Zeit", "Tag", "Wochentag"]);
  check("Hierarchie Jahr: flache Jahre", Array.isArray(h.Jahr) && h.Jahr.length > 0 && !h.Jahr[0]?.children, h.Jahr?.map((y) => y.key).join(","));
  check("Hierarchie Monat: Jahr > Monat", !!h.Monat?.[0]?.children?.length);

  const wk = h.Zeit?.[0]?.children?.[0];
  check("Hierarchie Zeit: Jahr > Monat > Woche", !!wk?.children && wk.children.every((c) => !c.children?.length), wk ? `${wk.key} ohne Kinder` : "–");

  const tagWeek = h.Tag?.[0]?.children?.[0]?.children?.[0];
  const dayNode = tagWeek?.children?.[0];
  check("Hierarchie Tag: Jahr > Monat > Woche > Tag", !!dayNode && !dayNode.children, dayNode?.key);
  const factDay = f0.dims["Tag"];
  const treeDays = h.Tag?.[0]?.children?.flatMap((m) => m.children?.flatMap((w) => w.children ?? []) ?? []) ?? [];
  check("Tag-Hierarchie und Facts gleiche Mitglieder", treeDays.some((d) => d.key === factDay), factDay);

  // ── Mitgliederliste (Picker) ──────────────────────────────────────────────
  const ms = dimensionMembers(eingang, facts);
  check("Mitglieder: Jahr-Liste", (ms.Jahr?.length ?? 0) > 0, ms.Jahr?.map((m) => m.key).join(","));
  const tagMember = ms.Tag?.[0];
  check("Mitglieder: Tag mit deutschem Namen", !!tagMember && /^\d{1,2}\. [A-ZÄ][a-zä]{2}\. \d{4}$/.test(tagMember.label), tagMember ? `${tagMember.key} → ${tagMember.label}` : "–");
  // Reihenfolge = Zeitreihenfolge der Daten (deutsche Datumsstrings sind nicht lexikografisch sortierbar)
  const expected = [...new Set(days)].sort().map(dayLabel);
  check("Mitglieder: Tag chronologisch", JSON.stringify(ms.Tag?.map((m) => m.key)) === JSON.stringify(expected), `${ms.Tag?.length} vs ${expected.length}`);

  // Wochentag bleibt ohne Hierarchie (flache fixe Mitglieder)
  check("Wochentag: keine Hierarchie", !("Wochentag" in h));
}

main();
