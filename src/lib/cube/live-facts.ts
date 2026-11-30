import "server-only";
import { ensureCubes, loadSourceTable } from "./definition-store";
import { daysFromRows, factsFromRows } from "./definition";
import type { CubeFact } from "./schema";

/**
 * The facts of a cube: the cube's definition applied to the rows of its source
 * table. This is the one place facts are loaded; a real source (history store,
 * collector) only has to appear as a source table in `definition-store.ts`.
 *
 * `teams` limits the rows to those teams (cubes with a team column); null = all
 * rows. Callers decide that from the viewer's rights BEFORE calling (`cubeScope`).
 */
export type CubeFacts = {
  facts: CubeFact[];
  /** The distinct days of the date columns – the basis of the time hierarchies. */
  days: string[];
  /** "sample" = generated sample data, "csv" = uploaded file, "api" = API source. */
  source: "sample" | "csv" | "api";
  sourceLabel: string;
  asOf: string;
};

const cache = new Map<string, { stamp: string; facts: CubeFact[]; days: string[] }>();

export async function loadCubeFacts(cubeId: string, teams: readonly string[] | null): Promise<CubeFacts> {
  const defs = await ensureCubes();
  const def = defs.find((d) => d.id === cubeId);
  const table = def ? await loadSourceTable(def.source) : null;
  if (!def || !table) return { facts: [], days: [], source: "sample", sourceLabel: "–", asOf: new Date().toISOString() };

  // recompute only when the definition or the source changed
  const key = `${cubeId}:${teams ? [...teams].sort().join(",") : "*"}`;
  const stamp = `${def.updatedAt ?? "builtin"}|${table.info.asOf}|${table.info.rowCount}`;
  let hit = cache.get(key);
  if (!hit || hit.stamp !== stamp) {
    hit = { stamp, facts: factsFromRows(def, table.rows, teams ?? undefined), days: daysFromRows(def, table.rows, teams ?? undefined) };
    cache.set(key, hit);
  }
  return { facts: hit.facts, days: hit.days, source: table.info.kind, sourceLabel: table.info.label, asOf: table.info.asOf };
}
