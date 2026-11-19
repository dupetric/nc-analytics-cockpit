import type { Team } from "../teams";
import type { Snapshot } from "./schema";

/** ISO 8601 calendar week */
function isoWeek(d: Date): number {
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  return Math.ceil(((t.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
}

/** 8 weeks of history ending last week, 7 weeks of forecast */
function weekLabels(now: Date): string[] {
  const labels: string[] = [];
  for (let i = -8; i < 7; i++) {
    labels.push(`KW ${isoWeek(new Date(now.getTime() + i * 7 * 86400000))}`);
  }
  return labels;
}

function previousWorkday(now: Date): Date {
  const d = new Date(now);
  do d.setDate(d.getDate() - 1);
  while (d.getDay() === 0 || d.getDay() === 6);
  return d;
}

const technical: Omit<Snapshot, "generatedAt" | "dataAsOf" | "flow"> & { flow: Omit<Snapshot["flow"], "weeks"> } = {
  team: "technical",
  source: "mock",
  queues: ["Rootserver", "Webhosting", "vServer", "Domains"],
  kpis: {
    day: [
      { label: "Offene Tickets", value: 312, hint: { bold: "+41", post: "seit Montag" }, status: "warn" },
      { label: "Eingang / geschlossen", value: 74, suffix: "/ 63", hint: { pre: "Netto", bold: "+11" }, status: "warn" },
      { label: "Ø Erstantwortzeit", value: 3.4, suffix: "h", hint: { pre: "Ziel", bold: "< 4 h" }, status: "ok" },
    ],
    "7d": [
      { label: "Offene Tickets", value: 312, hint: { bold: "+41", post: "in 7 Tagen" }, status: "warn" },
      { label: "Eingang / geschlossen", value: 377, suffix: "/ 336", hint: { pre: "Netto", bold: "+41" }, status: "bad" },
      { label: "Ø Erstantwortzeit", value: 2.9, suffix: "h", hint: { pre: "Ziel", bold: "< 4 h" }, status: "ok" },
    ],
    "30d": [
      { label: "Offene Tickets", value: 312, hint: { bold: "+58", post: "in 30 Tagen" }, status: "warn" },
      { label: "Eingang / geschlossen", value: 1532, suffix: "/ 1474", hint: { pre: "Netto", bold: "+58" }, status: "warn" },
      { label: "Ø Erstantwortzeit", value: 3.1, suffix: "h", hint: { pre: "Ziel", bold: "< 4 h" }, status: "ok" },
    ],
  },
  actions: [
    { severity: "bad", title: "14 Tickets ohne Erstantwort seit über 4 h", detail: "11 davon in der Queue Rootserver, 6 seit gestern Abend", cta: "Tickets anzeigen", ask: "Welche Tickets warten seit über 4 Stunden auf eine Erstantwort?" },
    { severity: "bad", title: "Rückstau wächst den 4. Tag in Folge", detail: "Eingang seit Donnerstag über den Abschlüssen, Bestand +41 in dieser Woche", cta: "Verlauf öffnen", ask: "Warum wächst der Rückstau seit Donnerstag?" },
    { severity: "warn", title: "Prognose überschreitet Kapazität in 3 Wochen", detail: "390–430 erwartete Tickets pro Woche, machbar sind etwa 368", cta: "Prognose", ask: "Wie könnte unser Ticketvolumen in 2 Monaten aussehen?" },
    { severity: "warn", title: "T. Wagner 2 Wochen unter Team-Median", detail: "4,1 Worklogs/Tag gegenüber 7,3 · Ticketmix: viele Eskalationen", cta: "Einzelansicht", ask: "Wie hat sich T. Wagner in den letzten 30 Werktagen entwickelt?" },
    { severity: "good", title: "Wiedereröffnungsquote sinkt auf 7,4 %", detail: "nach 8,2 % im Vormonat, deutlichster Rückgang bei Mail-Tickets", cta: "Details", ask: "Wie hat sich die Wiedereröffnungsquote entwickelt?" },
  ],
  openByQueue: [
    { name: "Rootserver", open: 128, under24h: 67, from24to48h: 39, over48h: 22 },
    { name: "Webhosting", open: 94, under24h: 60, from24to48h: 27, over48h: 7 },
    { name: "vServer", open: 51, under24h: 36, from24to48h: 14, over48h: 1 },
    { name: "Domains", open: 39, under24h: 33, from24to48h: 6, over48h: 0 },
  ],
  channels: "52 Mail · 16 Telefon · 6 Forum/Chat",
  flow: {
    incoming: [350, 357, 343, 353, 363, 360, 370, 377],
    closed: [345, 350, 348, 350, 353, 350, 360, 363],
    forecast: [
      { low: 382, mid: 388, high: 393 },
      { low: 388, mid: 397, high: 405 },
      { low: 395, mid: 405, high: 415 },
      { low: 400, mid: 412, high: 423 },
      { low: 403, mid: 418, high: 432 },
      { low: 407, mid: 423, high: 440 },
      { low: 410, mid: 430, high: 450 },
    ],
    capacityPerWeek: 368,
  },
  medianWorklogs: 7.3,
  members: [
    { name: "S. Novak", openAssigned: [6, 8, 10, 7, 9], overloaded: false, worklogsPerDay: 9.8, reopenRate: 3.9, assessment: "strong" },
    { name: "L. Hofer", openAssigned: [5, 7, 9, 6, 8], overloaded: false, worklogsPerDay: 8.9, reopenRate: 5.1, assessment: "strong" },
    { name: "J. Petrović", openAssigned: [6, 6, 7, 5, 6], overloaded: false, worklogsPerDay: 8.1, reopenRate: 6.3, assessment: "ok" },
    { name: "D. Maier", openAssigned: [8, 10, 10, 9, 10], overloaded: true, worklogsPerDay: 7.6, reopenRate: 7.0, assessment: "overloaded" },
    { name: "A. Kaya", openAssigned: [5, 6, 5, 7, 6], overloaded: false, worklogsPerDay: 7.3, reopenRate: 8.8, assessment: "ok" },
    { name: "R. Fischer", openAssigned: [4, 5, 6, 5, 4], overloaded: false, worklogsPerDay: 7.1, reopenRate: 6.2, assessment: "ok" },
    { name: "M. Schulz", openAssigned: [4, 4, 5, 3, 4], overloaded: false, worklogsPerDay: 6.9, reopenRate: 6.0, assessment: "ok" },
    { name: "K. Lindner", openAssigned: [6, 7, 6, 8, 7], overloaded: false, worklogsPerDay: 6.8, reopenRate: 12.6, assessment: "check_quality" },
    { name: "P. Egger", openAssigned: [3, 4, 3, 4, 3], overloaded: false, worklogsPerDay: 5.9, reopenRate: 7.7, assessment: "below_median" },
    { name: "T. Wagner", openAssigned: [3, 2, 3, 2, 3], overloaded: false, worklogsPerDay: 4.1, reopenRate: 9.8, assessment: "talk" },
  ],
  suggestedQuestions: [
    "Wer sind meine Top 5 im letzten Monat?",
    "Wie könnte unser Ticketvolumen in 2 Monaten aussehen?",
    "Wer hat die meisten Wiedereröffnungen?",
  ],
};

const basic: typeof technical = {
  team: "basic",
  source: "mock",
  queues: ["Kundenkonto", "Rechnungen", "Verträge", "Domains"],
  kpis: {
    day: [
      { label: "Offene Tickets", value: 186, hint: { bold: "−12", post: "seit Montag" }, status: "ok" },
      { label: "Eingang / geschlossen", value: 98, suffix: "/ 104", hint: { pre: "Netto", bold: "−6" }, status: "ok" },
      { label: "Ø Erstantwortzeit", value: 4.6, suffix: "h", hint: { pre: "Ziel", bold: "< 4 h" }, status: "bad" },
    ],
    "7d": [
      { label: "Offene Tickets", value: 186, hint: { bold: "−12", post: "in 7 Tagen" }, status: "ok" },
      { label: "Eingang / geschlossen", value: 472, suffix: "/ 484", hint: { pre: "Netto", bold: "−12" }, status: "ok" },
      { label: "Ø Erstantwortzeit", value: 4.2, suffix: "h", hint: { pre: "Ziel", bold: "< 4 h" }, status: "warn" },
    ],
    "30d": [
      { label: "Offene Tickets", value: 186, hint: { bold: "+9", post: "in 30 Tagen" }, status: "neutral" },
      { label: "Eingang / geschlossen", value: 2041, suffix: "/ 2032", hint: { pre: "Netto", bold: "+9" }, status: "neutral" },
      { label: "Ø Erstantwortzeit", value: 3.8, suffix: "h", hint: { pre: "Ziel", bold: "< 4 h" }, status: "ok" },
    ],
  },
  actions: [
    { severity: "bad", title: "Erstantwortzeit über Ziel bei Rechnungen", detail: "Ø 6,8 h in der Queue Rechnungen seit Monatsbeginn – Zahlungserinnerungen treiben den Eingang", cta: "Tickets anzeigen", ask: "Warum ist die Erstantwortzeit bei Rechnungen so hoch?" },
    { severity: "warn", title: "Kündigungsanfragen +35 % gegenüber Vormonat", detail: "Vor allem Webhosting-Tarife, häufig mit Verweis auf die Preisanpassung", cta: "Details", ask: "Wie haben sich Kündigungsanfragen entwickelt?" },
    { severity: "warn", title: "M. Brandl mit 11 offenen Tickets am Limit", detail: "Doppelt so viele zugewiesene Tickets wie der Team-Median", cta: "Einzelansicht", ask: "Wie ist die Ticketlast im Team verteilt?" },
    { severity: "good", title: "Bestand sinkt die zweite Woche in Folge", detail: "Abschlüsse liegen stabil über dem Eingang", cta: "Verlauf öffnen", ask: "Wie hat sich unser Ticketbestand in den letzten Wochen entwickelt?" },
  ],
  openByQueue: [
    { name: "Rechnungen", open: 74, under24h: 41, from24to48h: 21, over48h: 12 },
    { name: "Kundenkonto", open: 58, under24h: 44, from24to48h: 11, over48h: 3 },
    { name: "Verträge", open: 35, under24h: 25, from24to48h: 8, over48h: 2 },
    { name: "Domains", open: 19, under24h: 17, from24to48h: 2, over48h: 0 },
  ],
  channels: "71 Mail · 22 Telefon · 5 Forum/Chat",
  flow: {
    incoming: [468, 455, 480, 471, 462, 490, 478, 472],
    closed: [460, 462, 470, 474, 470, 481, 486, 484],
    forecast: [
      { low: 455, mid: 470, high: 485 },
      { low: 452, mid: 468, high: 486 },
      { low: 458, mid: 476, high: 497 },
      { low: 462, mid: 482, high: 505 },
      { low: 470, mid: 492, high: 518 },
      { low: 478, mid: 503, high: 531 },
      { low: 485, mid: 512, high: 545 },
    ],
    capacityPerWeek: 495,
  },
  medianWorklogs: 9.4,
  members: [
    { name: "C. Huber", openAssigned: [5, 6, 5, 6, 5], overloaded: false, worklogsPerDay: 12.1, reopenRate: 2.8, assessment: "strong" },
    { name: "N. Yilmaz", openAssigned: [4, 5, 6, 5, 5], overloaded: false, worklogsPerDay: 11.0, reopenRate: 3.5, assessment: "strong" },
    { name: "E. Gruber", openAssigned: [5, 5, 4, 5, 6], overloaded: false, worklogsPerDay: 9.8, reopenRate: 4.9, assessment: "ok" },
    { name: "M. Brandl", openAssigned: [9, 10, 11, 10, 11], overloaded: true, worklogsPerDay: 9.6, reopenRate: 5.2, assessment: "overloaded" },
    { name: "F. Weber", openAssigned: [4, 4, 5, 4, 4], overloaded: false, worklogsPerDay: 9.2, reopenRate: 4.1, assessment: "ok" },
    { name: "I. Popescu", openAssigned: [5, 4, 4, 5, 4], overloaded: false, worklogsPerDay: 8.7, reopenRate: 9.9, assessment: "check_quality" },
    { name: "B. Koller", openAssigned: [3, 3, 4, 3, 3], overloaded: false, worklogsPerDay: 7.2, reopenRate: 5.0, assessment: "below_median" },
  ],
  suggestedQuestions: [
    "Wer sind meine Top 5 im letzten Monat?",
    "Welche Themen treiben den Eingang bei Rechnungen?",
    "Wie ist die Ticketlast im Team verteilt?",
  ],
};

export function mockSnapshot(team: Team, now = new Date()): Snapshot {
  const base = team === "technical" ? technical : basic;
  return {
    ...base,
    generatedAt: now.toISOString(),
    dataAsOf: previousWorkday(now).toISOString(),
    flow: { ...base.flow, weeks: weekLabels(now) },
  };
}
