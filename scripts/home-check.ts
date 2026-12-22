import assert from "node:assert/strict";
import { maySeeHomeMembers, visibleHomeSituation, visibleHomeSnapshot } from "../src/lib/dashboard/home-viewer";
import { mockSnapshot } from "../src/lib/report/mock-data";
import { queuePressure } from "../src/lib/tidi/queue-pressure";
import type { Situation } from "../src/lib/tidi/situation";
import type { ActiveTicket } from "../src/lib/tidi/tickets";
import type { User } from "../src/lib/session";
import { allowedScopes } from "../src/lib/teams";

const now = Date.parse("2026-10-25T10:00:00Z");
function ticket(key: string, age: number, queue: string | null, assigneeId?: string | null): ActiveTicket {
  return { key, status: "ready", createdAt: new Date(now - age * 3600000).toISOString(), queue: { name: queue ?? undefined }, assigneeId };
}
const older = { ...ticket("a", 3, "Billing", null), issueCreatedAt: ticket("a", 48, null).createdAt };
const groups = queuePressure([
  older, older, ticket("b", 24, "Billing", "assigned"), ticket("c", 0, "Other"),
  { ...ticket("d", 0, null), createdAt: "missing" }, ticket("e", -1, null),
], now);
assert.deepEqual(groups, [
  { name: "Billing", open: 2, under24h: 0, from24to48h: 1, over48h: 1, unknownAge: 0, unassigned: 1, unknownAssignment: 0 },
  { name: null, open: 2, under24h: 0, from24to48h: 0, over48h: 0, unknownAge: 2, unassigned: 0, unknownAssignment: 2 },
  { name: "Other", open: 1, under24h: 1, from24to48h: 0, over48h: 0, unknownAge: 0, unassigned: 0, unknownAssignment: 1 },
]);
assert.deepEqual(queuePressure([], now), []);

const mixed: Pick<User, "role" | "memberships"> = {
  role: "employee", memberships: [{ team: "technical", role: "teamlead" }, { team: "basic", role: "employee" }],
};
assert.deepEqual(allowedScopes({ role: "teamlead", teams: ["technical"] }), ["technical"]);
assert.deepEqual(allowedScopes({ role: "head_of", teams: ["basic", "technical"] }), ["technical", "basic", "both"]);
assert.ok(allowedScopes({ role: "admin", teams: [] }).includes("all"));
assert.equal(maySeeHomeMembers(mixed, "technical"), true);
assert.equal(maySeeHomeMembers(mixed, "basic"), false);
assert.equal(maySeeHomeMembers(mixed, "both"), false);
assert.equal(maySeeHomeMembers(mixed, "all"), false);
const stored = mockSnapshot("technical", new Date(now));
const limited = visibleHomeSnapshot(stored, false)!;
assert.ok(stored.members.length > 0 && stored.actions.length > 0);
assert.deepEqual([limited.members, limited.actions, limited.suggestedQuestions], [[], [], []]);
assert.equal(limited.openByQueue, stored.openByQueue);
assert.equal(visibleHomeSnapshot(stored, true), stored);
assert.equal(visibleHomeSnapshot(null, true), null);

const stats: Situation["teamStats"] = { kind: "members", rows: { day: [{
  name: "Test member", open: 2, maxActive: 5, waiting: 1, answered: 3, closed: 1,
  availability: "online", reopenRatePct: null,
}], "7d": [], "30d": [] } };
const zero = { posts: 0, ready: 0, prompted: 0, edited: 0 };
const situation: Situation = {
  teamStats: stats, actions: [], queuePressure: groups, fetchedAt: new Date(now).toISOString(),
  kpis: { day: [], "7d": [], "30d": [] }, weekly: { weeks: [], starts: [], spans: [], incoming: [], closed: [], reopened: [] },
  ai: { totals: { day: zero, "7d": zero, "30d": zero }, fetchedAt: new Date(now).toISOString() },
};
assert.equal(visibleHomeSituation(situation, false).teamStats.rows.day.length, 0);
assert.equal(visibleHomeSituation(situation, true).teamStats.rows.day.length, 1);
console.log("Home checks passed: queue age boundaries, missing fields, duplicates, mixed memberships and cache isolation.");
