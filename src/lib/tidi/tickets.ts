import { tidiGet } from "./api";

/**
 * The fields of an active Ticket the cockpit uses. Titles, descriptions and customer
 * data are never read from these objects.
 */
export type ActiveTicket = {
  key: string;
  status: string;
  jiraStatusName?: string | null;
  priority?: string | null;
  priorityTier?: string | null;
  assigneeId?: string | null;
  commentCount?: number | null;
  issueCreatedAt?: string | null;
  createdAt: string;
  queue?: { name?: string } | null;
  customerStatus?: { isVip?: boolean; hasSlaPlus?: boolean } | null;
};

const PAGE = 50;
const PARALLEL = 6;
const CACHE_MS = 2 * 60_000;
const cache = new Map<string, { at: number; items: ActiveTicket[] }>();

/** Loads page 1, then the remaining pages in parallel (at most 6 requests at a time). */
async function allPages(first: { items: ActiveTicket[]; total: number }, page: (offset: number) => Promise<ActiveTicket[]>) {
  const offsets: number[] = [];
  for (let o = PAGE; o < first.total; o += PAGE) offsets.push(o);
  const items = [...first.items];
  for (let i = 0; i < offsets.length; i += PARALLEL) {
    const pages = await Promise.all(offsets.slice(i, i + PARALLEL).map(page));
    for (const p of pages) items.push(...p);
  }
  return items;
}

async function cached(key: string, load: () => Promise<ActiveTicket[]>): Promise<ActiveTicket[]> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.items;
  const items = await load();
  cache.set(key, { at: Date.now(), items });
  return items;
}

/** All active Tickets (ready or in progress) of one TiDi team. Cached 2 minutes. */
export function teamActiveTickets(teamId: string): Promise<ActiveTicket[]> {
  return cached(`team:${teamId}`, async () => {
    // layout=list requires limit=50
    const get = (offset: number) =>
      tidiGet<{ page: { items: ActiveTicket[]; total: number } }>(`/ticket-overview/teams/${teamId}`, {
        layout: "list",
        limit: PAGE,
        offset,
        statusView: "active",
      }).then((r) => r.page);
    return allPages(await get(0), (o) => get(o).then((p) => p.items));
  });
}

/** All active Tickets of TiDi (every Queue). Cached 2 minutes. */
export function allActiveTickets(): Promise<ActiveTicket[]> {
  return cached("all", async () => {
    const get = (offset: number) =>
      tidiGet<{ items: ActiveTicket[]; total: number }>("/tickets", { statusView: "active", limit: PAGE, offset });
    return allPages(await get(0), (o) => get(o).then((p) => p.items));
  });
}

export function ageHours(t: ActiveTicket, now = Date.now()): number {
  return (now - Date.parse(t.issueCreatedAt ?? t.createdAt)) / 3_600_000;
}

/**
 * Approximation of "no first response yet": no comment at all. Comments can also be
 * customer follow-ups or internal notes, so call it "ohne Kommentar", never "ohne Erstantwort".
 */
export function withoutComment(t: ActiveTicket): boolean {
  return (t.commentCount ?? 0) === 0;
}

/** TiDi mixes "medium" (priority) and "Medium" (priorityTier) – one spelling per level */
export function priorityLabel(t: ActiveTicket): string {
  const p = t.priorityTier ?? t.priority;
  return p ? p.charAt(0).toUpperCase() + p.slice(1).toLowerCase() : "Unbekannt";
}

export function queueName(t: ActiveTicket): string {
  return t.queue?.name ?? "(keine Queue)";
}
