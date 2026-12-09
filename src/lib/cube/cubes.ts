/**
 * Cube registry – which cubes exist.
 *
 * Cubes are not written by hand: each one is derived from a cube definition, a
 * mapping of source columns (`definition.ts`). The built-in ones (`builtin.ts`)
 * are always here. Definitions an admin created in "Datenmodell" are added on the
 * server by `ensureCubes()` (`definition-store.ts`) and in the browser by the
 * page that received them (`registerCubes`).
 *
 * PURE module: importable from client components, server code and scripts.
 */

import { BUILTIN_DEFINITIONS } from "./builtin";
import { SAMPLE_SOURCE } from "./dataset";
import { cubeFromDefinition } from "./definition";
import type { CubeDef } from "./schema";

const BUILTIN: CubeDef[] = BUILTIN_DEFINITIONS.map((d) => cubeFromDefinition(d, SAMPLE_SOURCE, { groupsAreHeadings: true }));

/**
 * Old reports use these keys; they stay valid but carry no data and are not
 * offered in the report builder.
 */
BUILTIN.find((c) => c.id === "eingang")!.measures.push({ key: "prognose", label: "Prognose (Mitte)", aggregate: "sum", hidden: true });
BUILTIN.find((c) => c.id === "mitarbeiter")!.measures.push({ key: "worklogs", label: "Worklogs/Tag", aggregate: "avg", decimals: 1, hidden: true });

/** All cubes known right now: the built-in ones first, then the registered ones. */
export const CUBES: CubeDef[] = [...BUILTIN];

/** Replaces the cubes that come from stored definitions. Built-in ids cannot be overridden. */
export function registerCubes(custom: CubeDef[]): void {
  CUBES.length = 0;
  CUBES.push(...BUILTIN, ...custom.filter((c) => !BUILTIN.some((b) => b.id === c.id)));
}

export function getCube(id: string): CubeDef | undefined {
  return CUBES.find((c) => c.id === id);
}
