import { getChatConnection } from "../ai-config";
import { loadBrand } from "../brand";
import { getConfig } from "../config";
import { parseJsonObject, runAgent } from "../llm";
import { TEAM_LABEL, type Team } from "../teams";
import { openTidi } from "../tidi";
import { mockSnapshot } from "./mock-data";
import { snapshotSchema, type Snapshot } from "./schema";

const ASSESSMENTS =
  'strong = deutlich über Median bei guter Qualität; ok = im Rahmen; overloaded = viele offene Tickets; below_median = Worklogs unter Median; check_quality = Reopen-Quote deutlich über Median; talk = über längere Zeit klar unter Median';

function prompt(team: Team, example: Snapshot, brandName = "netcup Analytics Cockpit"): string {
  const safeBrand = brandName.replace(/[\r\n]+/g, " ").trim() || "Analytics Cockpit";
  return [
    `Erstelle den Tagesbericht für ${safeBrand}, ${TEAM_LABEL[team]} (team="${team}").`,
    "Hole alle Zahlen über die TiDi-Tools. Erfinde nichts – fehlt etwas, nimm 0 bzw. eine leere Liste und erwähne es in actions.",
    "",
    "Inhalt:",
    "- kpis: je Zeitraum (day = letzter Werktag, 7d, 30d) offene Tickets, Eingang/geschlossen, Ø Erstantwortzeit (Ziel < 4 h).",
    "- actions: 3–6 wichtigste Auffälligkeiten, dringendste zuerst, jede mit einer Folgefrage in `ask`.",
    "- openByQueue: offene Tickets je Queue mit Altersverteilung.",
    "- flow: 8 Wochen Eingang/Abschlüsse, dann eine Prognose für 7 Wochen (80-%-Band) auf Basis der Historie, plus realistische Wochenkapazität.",
    `- members: letzte 30 Werktage pro Mitarbeiter; assessment: ${ASSESSMENTS}.`,
    "- suggestedQuestions: 3 sinnvolle Fragen für den Teamlead.",
    "",
    "Antworte am Ende ausschließlich mit einem JSON-Objekt exakt in dieser Struktur (Beispielwerte ersetzen):",
    JSON.stringify(example),
  ].join("\n");
}

/** Builds the dashboard snapshot for one team – from TiDi via LLM + MCP, or from sample data in mock mode. */
export async function generateSnapshot(team: Team): Promise<Snapshot> {
  const cfg = getConfig();
  if (cfg.TIDI_MODE === "mock") return mockSnapshot(team);

  const [chat, brand] = await Promise.all([getChatConnection(), loadBrand()]);
  const safeBrand = brand.name.replace(/[\r\n]+/g, " ").trim() || "Analytics Cockpit";
  const tidi = await openTidi([team]);
  try {
    const base = prompt(team, mockSnapshot(team), safeBrand);
    let lastError = "";
    for (let attempt = 1; attempt <= 2; attempt++) {
      const raw = await runAgent({
        model: cfg.LLM_MODEL_REPORTS,
        connection: { baseUrl: chat.baseUrl, apiKey: chat.apiKey },
        reasoning: cfg.LLM_REASONING_REPORTS,
        system: `Du bist ein sorgfältiger Datenanalyst für ${safeBrand}. Du arbeitest nur mit Daten aus den Tools.`,
        prompt: lastError ? `${base}\n\nDein letzter Versuch war ungültig: ${lastError}` : base,
        tools: tidi,
        maxSteps: 20,
        json: true,
      });
      const now = new Date().toISOString();
      const parsed = snapshotSchema.safeParse({
        ...(parseJsonObject(raw) as object),
        team,
        source: "tidi",
        generatedAt: now,
      });
      if (parsed.success) return parsed.data;
      lastError = parsed.error.issues.slice(0, 10).map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    }
    throw new Error(`Report für ${team} ungültig: ${lastError}`);
  } finally {
    await tidi.close();
  }
}
