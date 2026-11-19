/**
 * Cube registry – the source of truth for which cubes exist.
 *
 * Every cube has a schema here and a fact extractor in `facts.ts`. Reports may
 * use any number of cubes; each MDX query picks one via `FROM [cubeId]`.
 */

import type { CubeDef } from "./schema";

/** Offene Tickets je Queue und Alterskorb – aus `snapshot.openByQueue`. */
export const TICKETS_CUBE: CubeDef = {
  id: "tickets",
  label: "Tickets",
  description: "Offene Tickets nach Queue und Alter des ältesten (offenen) Tickets.",
  dimensions: [
    // Queue-Mitglieder sind team-abhängig (snapshot.queues) und werden aus den Fakten ermittelt.
    { key: "Queue", label: "Queue" },
    {
      key: "Alter",
      label: "Alter",
      members: ["unter24h", "24-48h", "ueber48h"],
      memberLabels: { "unter24h": "< 24 h", "24-48h": "24–48 h", ueber48h: "> 48 h" },
    },
  ],
  measures: [{ key: "offene", label: "Offene Tickets", aggregate: "sum" }],
};

/** Wöchentlicher Ticketfluss (Eingang/Geschlossen) plus Prognose – aus `snapshot.flow`. */
export const EINGANG_CUBE: CubeDef = {
  id: "eingang",
  label: "Eingang & Prognose",
  description: "Wöchentlicher Eingang, Abschlüsse und Prognoseband aus dem Ticketfluss.",
  dimensions: [{ key: "Zeit", label: "Zeit (Kalenderwoche)" }],
  measures: [
    { key: "eingang", label: "Eingang", aggregate: "sum" },
    { key: "geschlossen", label: "Geschlossen", aggregate: "sum" },
    { key: "prognose", label: "Prognose (Mitte)", aggregate: "sum" },
    // Berechnete Measures: nach Zeilen-Aggregation ausgewertet, `+ - * /` only.
    { key: "saldo", label: "Saldo (Eingang − Geschlossen)", calculated: "eingang - geschlossen", decimals: 0 },
    { key: "schliessquote", label: "Schließquote (%)", calculated: "geschlossen / eingang * 100", decimals: 1 },
  ],
};

/** Worklogs und Wiedereröffnungsquote je Mitglied – aus `snapshot.members`. */
export const MITARBEITER_CUBE: CubeDef = {
  id: "mitarbeiter",
  label: "Mitarbeiter",
  description: "Worklogs pro Tag und Wiedereröffnungsquote je Teammitglied.",
  dimensions: [{ key: "Mitglied", label: "Mitglied" }],
  measures: [
    { key: "worklogs", label: "Worklogs/Tag", aggregate: "avg", decimals: 1 },
    { key: "reopen", label: "Reopen-Rate (%)", aggregate: "avg", decimals: 1 },
  ],
};

/** All cubes known to the system. */
export const CUBES: CubeDef[] = [TICKETS_CUBE, EINGANG_CUBE, MITARBEITER_CUBE];

export function getCube(id: string): CubeDef | undefined {
  return CUBES.find((c) => c.id === id);
}
