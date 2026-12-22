import type { Snapshot } from "../report/schema";
import { canSeePerPersonIn } from "../roles";
import type { User } from "../session";
import { scopeTeams, type Scope } from "../teams";
import type { Situation } from "../tidi/situation";

/** A combined member table may include either team; never grant it on one membership alone. */
export function maySeeHomeMembers(user: Pick<User, "role" | "memberships">, scope: Scope): boolean {
  const teams = scopeTeams(scope);
  return teams.length > 0 && teams.every(team => canSeePerPersonIn(user, [team]));
}

/** Project before crossing the server/client boundary. Do not mutate the shared per-scope cache. */
export function visibleHomeSituation(situation: Situation, members: boolean): Situation {
  if (members || situation.teamStats.kind === "teams") return situation;
  return { ...situation, teamStats: { kind: "members", rows: { day: [], "7d": [], "30d": [] } } };
}

export function visibleHomeSnapshot(snapshot: Snapshot | null, members: boolean): Snapshot | null {
  // Generated action and suggestion prose can also refer to individuals.
  if (!snapshot || members) return snapshot;
  return { ...snapshot, members: [], medianWorklogs: 0, actions: [], suggestedQuestions: [] };
}
