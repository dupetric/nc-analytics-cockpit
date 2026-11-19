/**
 * Fact extraction: turns the per-team dashboard snapshot into a flat fact list
 * for each cube. Every cube in the registry has exactly one extractor here.
 *
 * Facts are derived from the *aggregated* snapshot (there is no raw ticket data
 * in the system yet). The cube schema stays stable if raw TiDi facts are added
 * later – only this extractor would gain a second source.
 */

import type { Snapshot } from "../report/schema";
import type { CubeFact } from "./schema";

const TICKET_AGE_BUCKETS: Array<{ key: string; field: "under24h" | "from24to48h" | "over48h" }> = [
  { key: "unter24h", field: "under24h" },
  { key: "24-48h", field: "from24to48h" },
  { key: "ueber48h", field: "over48h" },
];

export function extractTicketsFacts(s: Snapshot): CubeFact[] {
  const facts: CubeFact[] = [];
  for (const q of s.openByQueue) {
    for (const b of TICKET_AGE_BUCKETS) {
      facts.push({ dims: { Queue: q.name, Alter: b.key }, measure: "offene", value: q[b.field] });
    }
  }
  return facts;
}

export function extractEingangFacts(s: Snapshot): CubeFact[] {
  const facts: CubeFact[] = [];
  const { weeks, incoming, closed, forecast } = s.flow;
  // flow.weeks = [Historiewoche(n)] + [Prognosewoche(n)]; forecast[j] maps onto
  // the weeks AFTER the history (weeks[incoming.length + j]).
  for (let i = 0; i < incoming.length && i < weeks.length; i++) {
    facts.push({ dims: { Zeit: weeks[i] }, measure: "eingang", value: incoming[i] });
  }
  for (let i = 0; i < closed.length && i < weeks.length; i++) {
    facts.push({ dims: { Zeit: weeks[i] }, measure: "geschlossen", value: closed[i] });
  }
  for (let j = 0; j < forecast.length; j++) {
    const wIdx = incoming.length + j;
    if (wIdx < weeks.length) {
      facts.push({ dims: { Zeit: weeks[wIdx] }, measure: "prognose", value: forecast[j].mid });
    }
  }
  return facts;
}

export function extractMitarbeiterFacts(s: Snapshot): CubeFact[] {
  const facts: CubeFact[] = [];
  for (const m of s.members) {
    facts.push({ dims: { Mitglied: m.name }, measure: "worklogs", value: m.worklogsPerDay });
    facts.push({ dims: { Mitglied: m.name }, measure: "reopen", value: m.reopenRate });
  }
  return facts;
}

/** Resolves facts for a cube id; unknown/special cube ids safely return []. */
export function extractFacts(cubeId: string, s: Snapshot): CubeFact[] {
  switch (cubeId) {
    case "tickets":
      return extractTicketsFacts(s);
    case "eingang":
      return extractEingangFacts(s);
    case "mitarbeiter":
      return extractMitarbeiterFacts(s);
    default:
      return [];
  }
}
