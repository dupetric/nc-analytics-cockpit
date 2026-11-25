/**
 * Sample data set of the cube engine – the data model in miniature.
 *
 * The model is a small star schema, independent of any ticket system:
 *
 *   fact_ticket        one row per Ticket (`TicketRow`): when it came in, when it was
 *                      first answered and closed, how often it was reopened
 *   dimensions         team, queue, priority, channel, customer status, assignee, time
 *
 * Every cube (`cubes.ts`) is a view on this table: `facts.ts` turns the rows into
 * the facts a cube aggregates. A real source (TiDi collector, Jira export, the
 * next ticket system) only has to deliver rows of this shape – cubes, engine,
 * report builder and reports stay unchanged.
 *
 * The rows are generated deterministically (fixed seed, fixed end date), so the
 * numbers are the same on every run and in every test. Names are invented.
 *
 * PURE module: importable from client components, server code and scripts.
 */

import type { Team } from "../teams";

export type TicketRow = {
  id: number;
  team: Team;
  queue: string;
  priority: "Kritisch" | "Hoch" | "Mittel" | "Niedrig";
  channel: "E-Mail" | "Webformular" | "Telefon" | "Chat";
  customer: "Standard" | "VIP" | "SLA-plus";
  /** Person the Ticket is assigned to; null = not assigned yet. */
  assignee: string | null;
  /** ISO day "YYYY-MM-DD" (Europe/Berlin) and hour of day the Ticket came in. */
  createdDay: string;
  createdAtMs: number;
  /** Hours until the first answer to the customer; null = not answered yet. */
  firstResponseHours: number | null;
  /** ISO day the Ticket was closed; null = still active. */
  closedDay: string | null;
  /** Hours from creation to closing; null = still active. */
  resolutionHours: number | null;
  /** Days on which the Ticket was reopened after closing. */
  reopenedDays: string[];
};

/** The sample data ends on this day ("today" of the sample world) and covers 16 weeks. */
export const SAMPLE_TODAY = "2026-11-22";
const WEEKS = 16;
const DAY_MS = 86_400_000;

const TEAM_SETUP: Record<Team, { seed: number; perWeek: number; queues: [string, number][]; people: string[] }> = {
  technical: {
    seed: 4711,
    perWeek: 96,
    queues: [
      ["Rootserver", 0.38],
      ["Webhosting", 0.3],
      ["vServer", 0.19],
      ["Domains", 0.13],
    ],
    people: ["S. Novak", "L. Hofer", "J. Petrović", "D. Maier", "A. Kaya", "R. Fischer", "M. Schulz", "K. Lindner", "P. Egger", "T. Wagner"],
  },
  basic: {
    seed: 1337,
    perWeek: 118,
    queues: [
      ["Rechnungen", 0.36],
      ["Kundenkonto", 0.32],
      ["Verträge", 0.19],
      ["Domains", 0.13],
    ],
    people: ["C. Huber", "N. Yilmaz", "E. Gruber", "M. Brandl", "F. Weber", "I. Popescu", "B. Koller"],
  },
};

/** Small deterministic random number generator (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(r: () => number, options: [T, number][]): T {
  let x = r();
  for (const [value, weight] of options) {
    if ((x -= weight) < 0) return value;
  }
  return options[options.length - 1][0];
}

function isoDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

const cache = new Map<Team, TicketRow[]>();

/** All sample Tickets of a team, oldest first. */
export function sampleTickets(team: Team): TicketRow[] {
  const hit = cache.get(team);
  if (hit) return hit;

  const setup = TEAM_SETUP[team];
  const r = rng(setup.seed);
  const end = Date.parse(`${SAMPLE_TODAY}T23:59:59Z`);
  const start = end - WEEKS * 7 * DAY_MS + 1000;
  const rows: TicketRow[] = [];
  let id = team === "technical" ? 100_000 : 200_000;

  for (let w = 0; w < WEEKS; w++) {
    // slow growth plus a bump in weeks 9–11 (an incident wave), so trends are visible
    const wave = w >= 9 && w <= 11 ? 1.25 : 1;
    const count = Math.round(setup.perWeek * (0.9 + w * 0.012) * wave * (0.92 + r() * 0.16));
    for (let i = 0; i < count; i++) {
      // weekdays carry most of the load
      let dayOfWeek = Math.floor(r() * 7);
      if (dayOfWeek >= 5 && r() < 0.7) dayOfWeek = Math.floor(r() * 5);
      const createdAtMs = start + (w * 7 + dayOfWeek) * DAY_MS + Math.floor((7 + r() * 13) * 3_600_000);
      if (createdAtMs > end) continue;

      const priority = pick<TicketRow["priority"]>(r, [
        ["Kritisch", 0.05],
        ["Hoch", 0.2],
        ["Mittel", 0.5],
        ["Niedrig", 0.25],
      ]);
      const customer = pick<TicketRow["customer"]>(r, [
        ["Standard", 0.86],
        ["VIP", 0.06],
        ["SLA-plus", 0.08],
      ]);
      const urgent = priority === "Kritisch" || priority === "Hoch" || customer !== "Standard";
      const ageHours = (end - createdAtMs) / 3_600_000;

      // first answer: urgent Tickets faster; a few stay unanswered for a long time
      const responseHours = Math.round((urgent ? 0.4 + r() * 3 : 0.8 + r() * 9) * (r() < 0.08 ? 4 : 1) * 10) / 10;
      const firstResponseHours = responseHours <= ageHours ? responseHours : null;

      // closing: most within two days, a long tail up to two weeks, a few Tickets get stuck
      const resolution = Math.round((urgent ? 4 + r() * 40 : 10 + r() * 90) * (r() < 0.1 ? 4 : 1) * (r() < 0.012 ? 12 : 1) * 10) / 10;
      const closed = firstResponseHours !== null && resolution <= ageHours;
      const closedAtMs = closed ? createdAtMs + resolution * 3_600_000 : null;

      const reopenedDays: string[] = [];
      if (closedAtMs !== null && r() < (team === "technical" ? 0.07 : 0.045)) {
        const reopenedAt = closedAtMs + (1 + r() * 5) * DAY_MS;
        if (reopenedAt <= end) reopenedDays.push(isoDay(reopenedAt));
      }

      rows.push({
        id: id++,
        team,
        queue: pick(r, setup.queues),
        priority,
        channel: pick<TicketRow["channel"]>(r, [
          ["E-Mail", 0.48],
          ["Webformular", 0.3],
          ["Telefon", 0.14],
          ["Chat", 0.08],
        ]),
        customer,
        assignee: closed || r() < 0.82 ? setup.people[Math.floor(Math.pow(r(), 1.4) * setup.people.length)] : null,
        createdDay: isoDay(createdAtMs),
        createdAtMs,
        firstResponseHours,
        closedDay: closedAtMs !== null ? isoDay(closedAtMs) : null,
        resolutionHours: closed ? resolution : null,
        reopenedDays,
      });
    }
  }

  rows.sort((a, b) => a.createdAtMs - b.createdAtMs);
  cache.set(team, rows);
  return rows;
}

/** Monday of the ISO week of a day. */
function mondayOf(day: string): Date {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d;
}

/** ISO calendar week of a day as the member of the week dimension, e.g. "KW 46". */
export function weekOf(day: string): string {
  const monday = mondayOf(day);
  const thursday = new Date(monday.getTime() + 3 * DAY_MS);
  const jan4 = new Date(Date.UTC(thursday.getUTCFullYear(), 0, 4));
  const week = 1 + Math.round((monday.getTime() - mondayOf(jan4.toISOString().slice(0, 10)).getTime()) / (7 * DAY_MS));
  return `KW ${week}`;
}

const MONTHS = ["Jan", "Feb", "Mär", "Apr", "Mai", "Jun", "Jul", "Aug", "Sep", "Okt", "Nov", "Dez"];

/** Month of a day as the member of the month dimension, e.g. "Nov 2026". */
export function monthOf(day: string): string {
  return `${MONTHS[Number(day.slice(5, 7)) - 1]} ${day.slice(0, 4)}`;
}

const WEEKDAYS = ["Mo", "Di", "Mi", "Do", "Fr", "Sa", "So"];

export function weekdayOf(day: string): string {
  return WEEKDAYS[(new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7];
}

/** Day of a day as the member of the day dimension, e.g. "24. Nov. 2026". */
export function dayLabel(day: string): string {
  return `${Number(day.slice(8, 10))}. ${MONTHS[Number(day.slice(5, 7)) - 1]}. ${day.slice(0, 4)}`;
}

/** Age of an active Ticket at the end of the sample data, in hours. */
export function ageHoursOf(t: TicketRow): number {
  return (Date.parse(`${SAMPLE_TODAY}T23:59:59Z`) - t.createdAtMs) / 3_600_000;
}

/** Id and name of the sample source in the data model. */
export const SAMPLE_SOURCE = { id: "beispiel-tickets", label: "Beispiel-Tickets" };

function ageGroup(hours: number): string {
  if (hours < 24) return "unter24h";
  if (hours < 48) return "24-48h";
  return hours < 7 * 24 ? "2-7d" : "ueber7d";
}

let flat: Record<string, unknown>[] | null = null;

/**
 * The sample Tickets of both teams as a flat table – the form every source has
 * in the data model (rows with named columns). The cube definitions map these
 * columns; nothing else reads the Tickets.
 */
export function sampleRows(): Record<string, unknown>[] {
  if (flat) return flat;
  flat = [...sampleTickets("technical"), ...sampleTickets("basic")].map((t) => {
    const open = t.closedDay === null;
    const age = Math.round(ageHoursOf(t) * 10) / 10;
    return {
      ticket_id: t.id,
      team: t.team,
      queue: t.queue,
      prioritaet: t.priority,
      kanal: t.channel,
      kundenstatus: t.customer,
      bearbeiter: t.assignee ?? "",
      zuweisung: t.assignee ? "zugewiesen" : "offen",
      eingang_am: t.createdDay,
      erstantwort_stunden: t.firstResponseHours ?? "",
      erstantwort_status: t.firstResponseHours === null ? "offen" : "erfolgt",
      geschlossen_am: t.closedDay ?? "",
      loesungszeit_stunden: t.resolutionHours ?? "",
      wiedereroeffnet_am: t.reopenedDays[0] ?? "",
      alter_stunden: open ? age : "",
      alter_gruppe: open ? ageGroup(age) : "",
    };
  });
  return flat;
}

export const SAMPLE_COLUMNS = [
  "ticket_id", "team", "queue", "prioritaet", "kanal", "kundenstatus", "bearbeiter", "zuweisung", "eingang_am", "erstantwort_stunden",
  "erstantwort_status", "geschlossen_am", "loesungszeit_stunden", "wiedereroeffnet_am", "alter_stunden", "alter_gruppe",
];
