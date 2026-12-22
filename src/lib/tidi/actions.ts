import { fmt } from "../../components/format";
import type { Action } from "../report/schema";
import type { WeeklyFlow } from "./situation";
import { ageHours, queueName, withoutComment, type ActiveTicket } from "./tickets";

/**
 * "Handlungsbedarf": rules that turn live TiDi data into a short list of findings.
 * Every threshold is named here and stated in the finding's text, so leads can see
 * why something shows up.
 */
export const RULES = {
  /** Tickets without a comment for longer than this are listed */
  waitingHours: 4,
  /** From this many such Tickets the finding is red instead of yellow */
  waitingBadCount: 20,
  /** Weekly reopen rate change (percentage points) vs. the 3 weeks before */
  reopenDeltaPp: 3,
  /** Weekly closed Tickets change vs. the 3 weeks before */
  closedDeltaPct: 15,
  /** Incoming above closed by more than this share over 7 days (only "Alle Teams") */
  backlogPct: 5,
};

const ORDER: Record<Action["severity"], number> = { bad: 0, warn: 1, good: 2 };

export function sortActions(actions: (Action | null)[]): Action[] {
  return actions.filter((a): a is Action => !!a).sort((a, b) => ORDER[a.severity] - ORDER[b.severity]);
}

/** Tickets without a comment for more than 4 h, and VIP / SLA-plus Tickets among them. */
export function waitingActions(tickets: ActiveTicket[], now = Date.now()): (Action | null)[] {
  const waiting = tickets.filter((t) => withoutComment(t) && ageHours(t, now) > RULES.waitingHours);
  if (!waiting.length) {
    // An unreported comment count or timestamp must not produce an all-clear.
    if (tickets.some(t => t.commentCount == null || !Number.isFinite(ageHours(t, now)) || ageHours(t, now) < 0)) return [];
    return [
      {
        severity: "good",
        title: `Keine Tickets ohne Kommentar seit über ${RULES.waitingHours} h`,
        detail: `Unter ${fmt(tickets.length)} aktiven Tickets ist kein Fall mit bekanntem Alter über ${RULES.waitingHours} h und bestätigten 0 Kommentaren erfasst.`,
        cta: "Details",
        ask: "Wie viele aktive Tickets haben wir gerade und wie alt sind sie?",
      },
    ];
  }
  const unassigned = waiting.filter((t) => t.assigneeId === null).length;
  const over24 = waiting.filter((t) => ageHours(t, now) > 24).length;
  const byQueue = new Map<string, number>();
  for (const t of waiting) byQueue.set(queueName(t), (byQueue.get(queueName(t)) ?? 0) + 1);
  const [topQueue, topCount] = [...byQueue].sort((a, b) => b[1] - a[1])[0];
  const vipOrSla = waiting.filter((t) => t.customerStatus?.isVip || t.customerStatus?.hasSlaPlus).length;

  return [
    {
      severity: waiting.length >= RULES.waitingBadCount ? "bad" : "warn",
      title: `${fmt(waiting.length)} Tickets ohne Kommentar seit über ${RULES.waitingHours} h`,
      detail: `${fmt(unassigned)} davon nicht zugewiesen, ${fmt(over24)} älter als 24 h · meiste in ${topQueue} (${fmt(topCount)})`,
      cta: "Tickets anzeigen",
      ask: `Welche Tickets warten seit über ${RULES.waitingHours} Stunden ohne Kommentar?`,
    },
    vipOrSla
      ? {
          severity: "bad",
          title: `${fmt(vipOrSla)} VIP- oder SLA-Plus-Tickets ohne Kommentar`,
          detail: `Seit über ${RULES.waitingHours} h ohne Kommentar – Kunden mit besonderer Zusage`,
          cta: "Tickets anzeigen",
          ask: `Welche VIP- oder SLA-Plus-Tickets warten seit über ${RULES.waitingHours} Stunden ohne Kommentar?`,
        }
      : null,
  ];
}

/** Members above their configured maximum of active Tickets (names only for a team selection). */
export function capacityAction(overMax: string[] | number): Action | null {
  const count = typeof overMax === "number" ? overMax : overMax.length;
  if (!count) return null;
  const names = typeof overMax === "number" ? "" : `: ${overMax.slice(0, 3).join(", ")}${overMax.length > 3 ? " …" : ""}`;
  return {
    severity: "warn",
    title: `${fmt(count)} ${count === 1 ? "Mitarbeiter" : "Mitarbeiter"} über dem Ticket-Maximum`,
    detail: `Mehr kapazitätswirksame Tickets als das eingestellte Maximum${names}`,
    cta: "Verteilung",
    ask: "Wie ist die Ticketlast im Team gerade verteilt?",
  };
}

/** Last complete week vs. the 3 complete weeks before (the first data week and the running week are left out). */
export function trendActions(weekly: WeeklyFlow): (Action | null)[] {
  const idx = weekly.weeks.map((_, i) => i).slice(1, -1);
  if (idx.length < 4) return [];
  const last = idx[idx.length - 1];
  const base = idx.slice(-4, -1);
  const closed = (i: number) => weekly.closed[i] ?? 0;
  const reopened = (i: number) => weekly.reopened[i] ?? 0;
  if ([...base, last].some((i) => closed(i) === 0)) return [];

  const avg = (xs: number[]) => xs.reduce((a, x) => a + x, 0) / xs.length;
  const label = weekly.weeks[last];
  const span = `${weekly.weeks[base[0]]}–${weekly.weeks[base[base.length - 1]]}`;

  const rateLast = (reopened(last) / closed(last)) * 100;
  const rateBase = avg(base.map((i) => (reopened(i) / closed(i)) * 100));
  const dRate = rateLast - rateBase;
  const reopen: Action | null =
    [...base, last].every((i) => weekly.reopened[i] != null) && Math.abs(dRate) >= RULES.reopenDeltaPp
      ? {
          severity: dRate > 0 ? "warn" : "good",
          title: `Reopen-Quote ${dRate > 0 ? "steigt" : "sinkt"} auf ${fmt(Math.round(rateLast * 10) / 10)} %`,
          detail: `${label} gegenüber ${fmt(Math.round(rateBase * 10) / 10)} % im Schnitt ${span}`,
          cta: "Details",
          ask: "Wie hat sich die Wiedereröffnungsquote in den letzten Wochen entwickelt?",
        }
      : null;

  const closedBase = avg(base.map(closed));
  const dClosed = ((closed(last) - closedBase) / closedBase) * 100;
  const throughput: Action | null =
    Math.abs(dClosed) >= RULES.closedDeltaPct
      ? {
          severity: dClosed > 0 ? "good" : "warn",
          title: `${dClosed > 0 ? "Mehr" : "Weniger"} Abschlüsse: ${fmt(closed(last))} in ${label}`,
          detail: `${dClosed > 0 ? "+" : ""}${fmt(Math.round(dClosed))} % gegenüber dem Schnitt ${span} (${fmt(Math.round(closedBase))} pro Woche)`,
          cta: "Verlauf",
          ask: "Wie haben sich die geschlossenen Tickets pro Woche entwickelt?",
        }
      : null;

  return [reopen, throughput];
}

/** Incoming vs. closed over the last 7 days (only available system-wide). */
export function backlogAction(incoming: number, closed: number): Action | null {
  if (!incoming && !closed) return null;
  const diff = incoming - closed;
  if (incoming > closed * (1 + RULES.backlogPct / 100)) {
    return {
      severity: "warn",
      title: `Eingang über den Abschlüssen: +${fmt(diff)} in 7 Tagen`,
      detail: `${fmt(incoming)} Tickets eingegangen, ${fmt(closed)} geschlossen`,
      cta: "Verlauf",
      ask: "Wie entwickelt sich der Eingang im Vergleich zu den Abschlüssen in den letzten Wochen?",
    };
  }
  return closed >= incoming
    ? {
        severity: "good",
        title: "Abschlüsse halten mit dem Eingang Schritt",
        detail: `${fmt(closed)} geschlossen bei ${fmt(incoming)} Eingängen in 7 Tagen`,
        cta: "Verlauf",
        ask: "Wie entwickelt sich der Eingang im Vergleich zu den Abschlüssen in den letzten Wochen?",
      }
    : null;
}
