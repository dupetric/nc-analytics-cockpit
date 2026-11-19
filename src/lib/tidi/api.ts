import { getConfig } from "../config";
import type { Team } from "../teams";

/** TiDi team id of a cockpit team (TIDI_TEAM_ID_BASIC / _TECHNICAL). */
export function tidiTeamId(team: Team): string {
  const cfg = getConfig();
  const id = team === "basic" ? cfg.TIDI_TEAM_ID_BASIC : cfg.TIDI_TEAM_ID_TECHNICAL;
  if (!id) throw new Error(`TIDI_TEAM_ID_${team.toUpperCase()} is not set`);
  return id;
}

/** Error from the TiDi REST API, with the HTTP status and TiDi's error code (e.g. INVALID_TOKEN). */
export class TidiApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message: string,
  ) {
    super(message);
  }
}

type Query = Record<string, string | number | undefined>;

/**
 * GET against the TiDi REST API (read-only by design: the token only allows GET).
 * Spec: docs/tidi-openapi.json
 */
export async function tidiGet<T>(path: string, query: Query = {}): Promise<T> {
  const cfg = getConfig();
  if (!cfg.TIDI_API_URL || !cfg.TIDI_TOKEN) throw new Error("TIDI_API_URL and TIDI_TOKEN must be set");

  const url = new URL(cfg.TIDI_API_URL.replace(/\/$/, "") + path);
  for (const [k, v] of Object.entries(query)) if (v !== undefined) url.searchParams.set(k, String(v));

  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${cfg.TIDI_TOKEN}`, Accept: "application/json" },
    signal: AbortSignal.timeout(30_000),
    cache: "no-store",
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: { code?: string; message?: string }; code?: string; message?: string } | null;
    const code = body?.error?.code ?? body?.code;
    const msg = body?.error?.message ?? body?.message ?? res.statusText;
    throw new TidiApiError(res.status, code, `TiDi ${res.status}${code ? ` ${code}` : ""} on ${path}: ${msg}`);
  }
  return (await res.json()) as T;
}

/**
 * Collects all pages of an offset-paginated list. TiDi may report `total: null`,
 * so we follow `nextOffset` (or keep going while full pages come back).
 */
export async function tidiGetAll<T>(path: string, query: Query = {}, limit = 100): Promise<T[]> {
  const items: T[] = [];
  for (let offset = 0, guard = 0; guard < 1000; guard++) {
    const page = await tidiGet<{ items: T[]; nextOffset?: number | null }>(path, { ...query, limit, offset });
    items.push(...page.items);
    if (page.nextOffset != null) offset = page.nextOffset;
    else if (page.nextOffset === undefined && page.items.length === limit) offset += limit;
    else break;
  }
  return items;
}

// Response types, only the fields the cockpit uses (see docs/tidi-openapi.json)

export type TidiMe = {
  user: { id: string; email: string; displayName: string; role: "User" | "TeamLead" | "Admin"; teamId: string | null };
};

export type TidiTeam = { id: string; name: string; memberCount: number; leaders?: { displayName?: string }[] };

export type TidiDashboard = {
  teams: number;
  users: number;
  queues: number;
  activeTickets: number;
  waitingTickets: number;
  unmappedTickets: number;
  availability?: { online: number; paused: number; offline: number };
};
