import "server-only";
import { canSeePerPersonIn } from "@/lib/roles";
import type { User } from "@/lib/session";
import { getCube } from "./cubes";
import { timeHierarchies, type TimePart } from "./definition";
import { ensureCubes, loadDefinition, loadSourceTable } from "./definition-store";
import { drillThroughRows, type DrillThroughCell, type DrillThroughResult } from "./drillthrough";
import { dimensionMembers } from "./engine";
import { queryCubeProps } from "./guard";
import { loadCubeFacts, type CubeFacts } from "./live-facts";
import { pageFilterLine, parseQuerySpec, resultKey, type CubeQuery } from "./query";
import { knownCubeList, runMdxOnFacts, runStructuredQuery, type CubeRun } from "./run";

/**
 * Server-side execution of cube queries with the VIEWER's rights.
 *
 * Every query – report builder, report view, API – goes through here. A report
 * has no team of its own data-wise: which teams it shows is part of the query (a
 * filter on the "Team" dimension, set by the author). The server only enforces
 * what the viewer may see at all:
 *
 * - cubes without per-person data: all rows
 * - per-person cubes: only the rows of teams in which the viewer has the
 *   per-person right (team lead, management); admins see all; everyone else none
 *
 * Only the result grid reaches the browser.
 */

export type CubeAnswer = CubeRun & {
  source?: CubeFacts["source"];
  sourceLabel?: string;
  asOf?: string;
  /**
   * The page-filter selection of a structured query as text ("Team: Team Basic ·
   * Queue: alle"), with the labels of the cube. Computed here so that the report
   * view does not need the cube registry in the browser.
   */
  pageLine?: string;
};

type Viewer = Pick<User, "role" | "teams" | "memberships">;

/** The teams whose rows the viewer may see in this cube (null = all), or why not. */
export function cubeScope(user: Viewer, cubeId: string): { teams: string[] | null } | { error: string } {
  const cube = getCube(cubeId);
  if (!cube) return { error: `Unbekannter Cube „[${cubeId}]“. Bekannte Cubes: ${knownCubeList()}.` };
  if (!cube.perPerson || user.role === "admin") return { teams: null };
  const teams = user.teams.filter((t) => canSeePerPersonIn(user, [t]));
  if (teams.length === 0) {
    return { error: "Diese Auswertung enthält Daten einzelner Personen und ist nur für Teamleads und Leitung sichtbar." };
  }
  return { teams };
}

function failed(err: unknown, cubeId: string): CubeAnswer {
  console.error(JSON.stringify({ event: "cube_facts_failed", cube: cubeId, error: String(err) }));
  return { ok: false, error: "Die Daten sind gerade nicht erreichbar. Bitte später erneut versuchen." };
}

/** Runs one structured query for the viewer. */
export async function runCubeForViewer(user: Viewer, cubeId: string, query: CubeQuery): Promise<CubeAnswer> {
  await ensureCubes();
  const scope = cubeScope(user, cubeId);
  if ("error" in scope) return { ok: false, error: scope.error };
  try {
    const data = await loadCubeFacts(cubeId, scope.teams);
    const run = runStructuredQuery(cubeId, query, data.facts);
    // `cubeScope` has already made sure the cube exists
    const pageLine = run.ok ? pageFilterLine(getCube(cubeId)!, query) : undefined;
    return { ...run, source: data.source, sourceLabel: data.sourceLabel, asOf: data.asOf, ...(pageLine ? { pageLine } : {}) };
  } catch (err) {
    return failed(err, cubeId);
  }
}

/** Runs an MDX-subset query (old reports, API) for the viewer. */
export async function runMdxForViewer(user: Viewer, cubeId: string, query: string): Promise<CubeAnswer> {
  await ensureCubes();
  const scope = cubeScope(user, cubeId);
  if ("error" in scope) return { ok: false, error: scope.error };
  try {
    const data = await loadCubeFacts(cubeId, scope.teams);
    return { ...runMdxOnFacts(cubeId, query, data.facts), source: data.source, sourceLabel: data.sourceLabel, asOf: data.asOf };
  } catch (err) {
    return failed(err, cubeId);
  }
}

/**
 * Members of all dimensions of a cube for the viewer (filter pickers of the
 * builder), plus the hierarchies of the time levels (Jahr: flat years,
 * Monat: years → months, Zeit: years → months → weeks, Tag: years → months →
 * weeks → days) for the dimension browser of the report editor.
 */
export async function cubeMembersForViewer(user: Viewer, cubeId: string) {
  await ensureCubes();
  const scope = cubeScope(user, cubeId);
  if ("error" in scope) return { ok: false as const, error: scope.error };
  try {
    const cube = getCube(cubeId)!;
    const data = await loadCubeFacts(cubeId, scope.teams);
    const parts = cube.dimensions.filter((d) => d.kind === "time").map((d) => d.key as TimePart);
    return {
      ok: true as const,
      members: dimensionMembers(cube, data.facts),
      hierarchies: data.days.length > 0 ? timeHierarchies(data.days, parts) : {},
      properties: data.memberProperties,
    };
  } catch (err) {
    console.error(JSON.stringify({ event: "cube_facts_failed", cube: cubeId, error: String(err) }));
    return { ok: false as const, error: "Die Daten sind gerade nicht erreichbar." };
  }
}

/**
 * Drill-through for the viewer: returns the underlying source rows matching a
 * clicked cell of a cube query, strictly enforced by `cubeScope` (per-person
 * cubes return only rows of teams where the viewer has the per-person right).
 */
export async function drillThroughForViewer(
  user: Viewer,
  cubeId: string,
  query: CubeQuery,
  cell: DrillThroughCell,
  limit?: number,
): Promise<{ ok: true; result: DrillThroughResult; sourceLabel: string } | { ok: false; error: string }> {
  await ensureCubes();
  const scope = cubeScope(user, cubeId);
  if ("error" in scope) return { ok: false, error: scope.error };
  try {
    const def = await loadDefinition(cubeId);
    const table = def ? await loadSourceTable(def.source) : null;
    if (!def || !table) {
      return { ok: false, error: "Die Datenquelle für diesen Cube ist nicht verfügbar." };
    }
    const res = drillThroughRows(def, table.rows, query, cell, scope.teams ?? undefined, limit, getCube(cubeId));
    if (!res.ok) return res;
    return { ok: true, result: res.result, sourceLabel: table.info.label };
  } catch (err) {
    console.error(JSON.stringify({ event: "cube_drillthrough_failed", cube: cubeId, error: String(err) }));
    return { ok: false, error: "Die Detaildaten sind gerade nicht erreichbar." };
  }
}

/**
 * Runs every `<QueryCube … />` of a report for the viewer. The result map is keyed
 * by `resultKey` and handed to the widgets, so no facts are shipped to the browser.
 */
export async function resolveReportCubes(user: Viewer, mdx: string): Promise<Record<string, CubeAnswer>> {
  await ensureCubes();
  const out: Record<string, CubeAnswer> = {};
  await Promise.all(
    queryCubeProps(mdx).map(async (p) => {
      if (!p.cube || (!p.spec && !p.query)) return;
      const key = resultKey(p.cube, p.spec, p.query);
      if (key in out) return;
      if (p.spec) {
        const parsed = parseQuerySpec(p.spec);
        out[key] = parsed.ok ? await runCubeForViewer(user, p.cube, parsed.query) : { ok: false, error: parsed.error };
      } else {
        out[key] = await runMdxForViewer(user, p.cube, p.query!);
      }
    }),
  );
  return out;
}
