import type { ActiveTicket } from "./tickets";

/** Counts for routing work, not ticket records. Age is time since ticket creation, not an SLA clock. */
export type QueuePressure = {
  name: string | null;
  open: number;
  under24h: number;
  from24to48h: number;
  over48h: number;
  unknownAge: number;
  unassigned: number;
  unknownAssignment: number;
};

/** The scoped active-ticket pages can overlap across teams and while paging a changing backlog. */
export function queuePressure(tickets: readonly ActiveTicket[], now: number): QueuePressure[] {
  const seen = new Set<string>();
  const groups = new Map<string | null, QueuePressure>();
  for (const ticket of tickets) {
    if (seen.has(ticket.key)) continue;
    seen.add(ticket.key);
    const name = ticket.queue?.name?.trim() || null;
    let row = groups.get(name);
    if (!row) {
      row = { name, open: 0, under24h: 0, from24to48h: 0, over48h: 0, unknownAge: 0, unassigned: 0, unknownAssignment: 0 };
      groups.set(name, row);
    }
    row.open++;
    // Absent assignment data is not evidence that the ticket is unowned.
    if (ticket.assigneeId === null) row.unassigned++;
    else if (!ticket.assigneeId) row.unknownAssignment++;
    const hours = (now - Date.parse(ticket.issueCreatedAt ?? ticket.createdAt)) / 3_600_000;
    if (!Number.isFinite(hours) || hours < 0) row.unknownAge++;
    else if (hours < 24) row.under24h++;
    else if (hours < 48) row.from24to48h++;
    else row.over48h++;
  }
  return [...groups.values()].sort((a, b) => b.over48h - a.over48h || b.open - a.open || (a.name ?? "").localeCompare(b.name ?? ""));
}
