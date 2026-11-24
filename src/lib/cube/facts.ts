/**
 * Facts of the built-in cubes from the sample ticket table. The mapping itself is
 * data (`builtin.ts`), the conversion is the same generic `factsFromRows` every
 * cube definition uses.
 *
 * PURE module: importable from client components, server code and scripts.
 */

import type { Team } from "../teams";
import { BUILTIN_DEFINITIONS } from "./builtin";
import { sampleRows } from "./dataset";
import { factsFromRows } from "./definition";
import type { CubeFact } from "./schema";

const cache = new Map<string, CubeFact[]>();

/** The facts of a built-in cube for one team; other cubes have none here. */
export function sampleFacts(cubeId: string, team: Team): CubeFact[] {
  const def = BUILTIN_DEFINITIONS.find((d) => d.id === cubeId);
  if (!def) return [];
  const key = `${cubeId}:${team}`;
  let facts = cache.get(key);
  if (!facts) {
    facts = factsFromRows(def, sampleRows(), [team]);
    cache.set(key, facts);
  }
  return facts;
}

/** Kept for callers that hold a snapshot: the facts of the snapshot's team. */
export function extractFacts(cubeId: string, s: { team: Team }): CubeFact[] {
  return sampleFacts(cubeId, s.team);
}
