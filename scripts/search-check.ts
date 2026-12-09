import { pick, rank, SEARCH_LIMIT } from "../src/lib/search";

/** `npm run search:check` – the search in the top bar: what matches, and in which order. */

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) console.log(`ok    ${name}`);
  else {
    failed++;
    console.error(`FEHLER ${name}${detail ? ` – ${detail}` : ""}`);
  }
}

const items = [
  { title: "Wochenstart Support", owner: "User" },
  { title: "Support-Queues offen", owner: "User" },
  { title: "Eingang und Saldo", description: "pro Woche für den Support", owner: "User" },
  { title: "Teamstatistik", owner: "Admin" },
  { title: "Überblick Abrechnung", owner: "User" },
];
const titles = (needle: string, limit?: number) => pick(needle, items, (x) => ({ title: x.title, other: [x.description, x.owner] }), limit).map((x) => x.title).join(" | ");

console.log("Suche: Treffer und Reihenfolge");
check("zu kurz: kein Treffer", rank("s", "Support") === null && rank(" ", "Support") === null);
check("Titel beginnt mit dem Text: zuerst", rank("supp", "Support-Queues offen") === 0);
check("ein Wort des Titels beginnt mit dem Text", rank("supp", "Wochenstart Support") === 1);
check("mitten im Wort", rank("port", "Wochenstart Support") === 2);
check("nur in der Beschreibung", rank("support", "Eingang und Saldo", "pro Woche für den Support") === 3);
check("kein Treffer", rank("xyz", "Support", "User") === null);
check("Groß-/Kleinschreibung und Umlaute", rank("ÜBERB", "Überblick Abrechnung") === 0);
check("mehrere Wörter: alle müssen vorkommen", rank("support woche", "Wochenstart Support") !== null && rank("support xyz", "Wochenstart Support") === null);
const order = titles("support");
check("Reihenfolge: Titelanfang, Wortanfang, Beschreibung", order === "Support-Queues offen | Wochenstart Support | Eingang und Saldo", order);
check("Owner wird durchsucht", titles("admin") === "Teamstatistik", titles("admin"));
check("Grenze pro Gruppe", pick("u", Array.from({ length: 20 }, (_, i) => `User ${i}`), (t) => ({ title: t })).length === 0 && pick("us", Array.from({ length: 20 }, (_, i) => `User ${i}`), (t) => ({ title: t })).length === SEARCH_LIMIT);

console.log(failed ? `\n${failed} CHECK(S) FEHLGESCHLAGEN` : "\nAlle Checks bestanden.");
process.exit(failed ? 1 : 0);
