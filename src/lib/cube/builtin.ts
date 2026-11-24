/**
 * The data areas that ship with the cockpit, as column mappings of the sample
 * ticket table (`sampleRows` in `dataset.ts`). They are ordinary cube
 * definitions: the same format an admin creates in "Datenmodell" for an own
 * source, only read-only.
 *
 * Keys are stored in reports: never rename one – add a new key and mark the old
 * one `hidden` instead.
 *
 * PURE module: importable from client components, server code and scripts.
 */

import { SAMPLE_SOURCE } from "./dataset";
import type { ColumnMapping, CubeDefinition } from "./definition";

const TEAM: ColumnMapping = { column: "team", role: "team", memberLabels: { basic: "Team Basic", technical: "Team Technical" } };
const QUEUE: ColumnMapping = { column: "queue", role: "dimension", key: "Queue", label: "Queue", group: "Ticket", description: "Queue, in der das Ticket liegt." };
const PRIORITY: ColumnMapping = {
  column: "prioritaet",
  role: "dimension",
  key: "Prioritaet",
  label: "Priorität",
  group: "Ticket",
  description: "Priorität des Tickets.",
  members: ["Kritisch", "Hoch", "Mittel", "Niedrig"],
};
const CHANNEL: ColumnMapping = {
  column: "kanal",
  role: "dimension",
  key: "Kanal",
  label: "Kanal",
  group: "Ticket",
  description: "Weg, über den das Ticket eingegangen ist.",
  members: ["E-Mail", "Webformular", "Telefon", "Chat"],
};
const CUSTOMER: ColumnMapping = {
  column: "kundenstatus",
  role: "dimension",
  key: "Kundenstatus",
  label: "Kundenstatus",
  group: "Kunde",
  description: "VIP- und SLA-plus-Kunden.",
  members: ["Standard", "VIP", "SLA-plus"],
};

/** Ticket flow over time: every date of a Ticket is an event on that day. */
const TICKETFLUSS: CubeDefinition = {
  id: "eingang",
  label: "Ticketfluss",
  description: "Eingang, Abschlüsse, Wiedereröffnungen und Bearbeitungszeiten im Zeitverlauf.",
  source: SAMPLE_SOURCE.id,
  columns: [
    TEAM,
    { column: "eingang_am", role: "date", key: "eingang", label: "Eingang", description: "Neu eingegangene Tickets (nach Eingangsdatum)." },
    { column: "geschlossen_am", role: "date", key: "geschlossen", label: "Geschlossen", description: "Geschlossene Tickets (nach Abschlussdatum)." },
    { column: "wiedereroeffnet_am", role: "date", key: "wiedereroeffnet", label: "Wiedereröffnet", description: "Wiedereröffnete Tickets (nach Datum der Wiedereröffnung)." },
    QUEUE,
    PRIORITY,
    CHANNEL,
    CUSTOMER,
    {
      column: "erstantwort_stunden",
      role: "measure",
      key: "erstantwort",
      label: "Ø Erstantwortzeit",
      aggregate: "avg",
      decimals: 1,
      unit: "h",
      bookedBy: "eingang_am",
      description: "Durchschnittliche Zeit bis zur ersten Antwort (nach Eingangsdatum).",
    },
    {
      column: "loesungszeit_stunden",
      role: "measure",
      key: "loesungszeit",
      label: "Ø Lösungszeit",
      aggregate: "avg",
      decimals: 1,
      unit: "h",
      bookedBy: "geschlossen_am",
      description: "Durchschnittliche Zeit vom Eingang bis zum Abschluss (nach Abschlussdatum).",
    },
  ],
  calculated: [
    { key: "saldo", label: "Saldo", formula: "eingang - geschlossen", decimals: 0, description: "Eingang minus Geschlossen. Positiv = der Bestand wächst." },
    { key: "schliessquote", label: "Schließquote", formula: "geschlossen / eingang * 100", decimals: 1, unit: "%", description: "Geschlossen im Verhältnis zum Eingang." },
    { key: "reopenquote", label: "Reopen-Quote", formula: "wiedereroeffnet / geschlossen * 100", decimals: 1, unit: "%", description: "Wiedereröffnet im Verhältnis zu Geschlossen." },
  ],
};

/** Active Tickets right now: the rows without a closing date. */
const TICKETBESTAND: CubeDefinition = {
  id: "tickets",
  label: "Ticketbestand",
  description: "Alle aktiven (noch nicht geschlossenen) Tickets des Teams, Stand jetzt.",
  source: SAMPLE_SOURCE.id,
  rowFilter: { column: "geschlossen_am", op: "empty" },
  rowCount: { key: "offene", label: "Aktive Tickets", description: "Anzahl der aktiven Tickets." },
  columns: [
    TEAM,
    QUEUE,
    {
      column: "alter_gruppe",
      role: "dimension",
      key: "Alter",
      label: "Alter",
      group: "Ticket",
      description: "Zeit seit Eingang des Tickets.",
      members: ["unter24h", "24-48h", "2-7d", "ueber7d"],
      memberLabels: { unter24h: "< 24 h", "24-48h": "24–48 h", "2-7d": "2–7 Tage", ueber7d: "> 7 Tage" },
    },
    PRIORITY,
    {
      column: "zuweisung",
      role: "dimension",
      key: "Zuweisung",
      label: "Zuweisung",
      group: "Ticket",
      description: "Ob das Ticket einer Person zugewiesen ist.",
      members: ["zugewiesen", "offen"],
      memberLabels: { zugewiesen: "Zugewiesen", offen: "Nicht zugewiesen" },
    },
    {
      column: "erstantwort_status",
      role: "dimension",
      key: "Antwort",
      label: "Erstantwort",
      group: "Ticket",
      description: "Ob der Kunde schon eine erste Antwort bekommen hat.",
      members: ["offen", "erfolgt"],
      memberLabels: { offen: "Noch keine Antwort", erfolgt: "Beantwortet" },
    },
    CHANNEL,
    CUSTOMER,
    { column: "alter_stunden", role: "measure", key: "alter_avg", label: "Ø Alter", aggregate: "avg", decimals: 1, unit: "h", description: "Durchschnittliches Alter der aktiven Tickets in Stunden." },
    { column: "alter_stunden", role: "measure", key: "alter_max", label: "Ältestes Ticket", aggregate: "max", decimals: 0, unit: "h", description: "Alter des ältesten aktiven Tickets in Stunden." },
  ],
  calculated: [],
};

/** Work per person over time: the assigned Tickets, with the person as a dimension. */
const BEARBEITUNG: CubeDefinition = {
  id: "mitarbeiter",
  label: "Bearbeitung je Person",
  description: "Abschlüsse, Wiedereröffnungen und Bearbeitungszeiten je Teammitglied. Nur für Teamleads und Leitung.",
  source: SAMPLE_SOURCE.id,
  rowFilter: { column: "bearbeiter", op: "notEmpty" },
  timeParts: ["Zeit", "Monat"],
  columns: [
    TEAM,
    { column: "bearbeiter", role: "dimension", key: "Mitglied", label: "Mitglied", group: "Person", personal: true, description: "Person, der das Ticket zugewiesen ist." },
    { column: "eingang_am", role: "date" },
    { column: "geschlossen_am", role: "date", key: "geschlossen", label: "Geschlossen", description: "Von der Person geschlossene Tickets." },
    { column: "wiedereroeffnet_am", role: "date", key: "wiedereroeffnet", label: "Wiedereröffnet", description: "Wiedereröffnete Tickets der Person." },
    QUEUE,
    PRIORITY,
    { column: "erstantwort_stunden", role: "measure", key: "erstantwort", label: "Ø Erstantwortzeit", aggregate: "avg", decimals: 1, unit: "h", bookedBy: "eingang_am", description: "Durchschnittliche Zeit bis zur ersten Antwort." },
    { column: "loesungszeit_stunden", role: "measure", key: "loesungszeit", label: "Ø Lösungszeit", aggregate: "avg", decimals: 1, unit: "h", bookedBy: "geschlossen_am", description: "Durchschnittliche Zeit vom Eingang bis zum Abschluss." },
  ],
  calculated: [{ key: "reopen", label: "Reopen-Quote", formula: "wiedereroeffnet / geschlossen * 100", decimals: 1, unit: "%", description: "Wiedereröffnet im Verhältnis zu Geschlossen." }],
};

export const BUILTIN_DEFINITIONS: CubeDefinition[] = [TICKETFLUSS, TICKETBESTAND, BEARBEITUNG];

export function isBuiltinCube(id: string): boolean {
  return BUILTIN_DEFINITIONS.some((d) => d.id === id);
}
