import { CUBES, getCube } from "./cubes";
import { executeQuery, type CubeResult, type ExecuteQueryOptions } from "./engine";
import { executeMdx } from "./eval";
import type { CubeIndex } from "./fact-index";
import type { AnyCubeQuery } from "./query";
import { extractFacts } from "./facts";
import { MdxQueryError, parseMdx } from "./mdx";
import type { CubeFact } from "./schema";
import type { Snapshot } from "../report/schema";

/**
 * Shared "run a cube query" pipeline – THE single entry point for cube queries.
 *
 * Both the render side (`QueryCube` widget via `ReportDataProvider`) and the
 * publish guard (server-side validation) go through this function, so a query
 * that is accepted in preview is guaranteed to be accepted at publication and
 * vice versa. The pipeline is fully schema-scoped: `parseMdx` is a declarative
 * parser (no code), `executeMdx` only aggregates the pre-extracted facts and
 * knows nothing beyond the cube schema – no SQL, no JS injection surface.
 */

export type CubeRun = { ok: true; result: CubeResult } | { ok: false; error: string };

export function knownCubeList(): string {
  return CUBES.map((c) => `[${c.id}]`).join(", ");
}

/**
 * Validates + runs a query against a snapshot. A `null` snapshot means
 * schema-only validation (used by the publish guard): the parser and the
 * dimension/measure/member checks still run, only the aggregation is empty.
 *
 * `extraFacts` (Cube ← Datenquellen) werden unter die Snapshot-Fakten
 * gemischt; der Snapshot bleibt die Standard-/Fallback-Quelle.
 */
export function runCubeQuery(cubeId: string, query: string, snapshot: Snapshot | null, extraFacts: CubeFact[] = []): CubeRun {
  const cube = getCube(cubeId);
  if (!cube) {
    return { ok: false, error: `Unbekannter Cube „[${cubeId}]“. Bekannte Cubes: ${knownCubeList()}.` };
  }

  let parsed;
  try {
    parsed = parseMdx(query);
  } catch (e) {
    return { ok: false, error: e instanceof MdxQueryError ? e.message : String(e) };
  }

  try {
    const facts = snapshot ? [...extractFacts(cube.id, snapshot), ...extraFacts] : extraFacts;
    return { ok: true, result: executeMdx(cube, facts, parsed) };
  } catch (e) {
    return { ok: false, error: e instanceof MdxQueryError ? e.message : String(e) };
  }
}

/** German error message when a cube query is not schema-valid, or null. Publish-guard helper. */
export function validateCubeQuery(cubeId: string, query: string): string | null {
  const run = runCubeQuery(cubeId, query, null);
  return run.ok ? null : run.error;
}

/**
 * Runs a structured query (v1 or v2, report builder, `spec` attribute) against
 * a `CubeIndex` or pre-extracted facts loaded on the server.
 */
export function runStructuredQuery(
  cubeId: string,
  query: AnyCubeQuery,
  data: CubeIndex | readonly CubeFact[],
  opts?: ExecuteQueryOptions,
): CubeRun {
  const cube = getCube(cubeId);
  if (!cube) {
    return { ok: false, error: `Unbekannter Cube „[${cubeId}]“. Bekannte Cubes: ${knownCubeList()}.` };
  }
  try {
    return { ok: true, result: executeQuery(cube, data, query, opts) };
  } catch (e) {
    return { ok: false, error: e instanceof MdxQueryError ? e.message : String(e) };
  }
}

/** Runs an MDX-subset query against a `CubeIndex` or facts loaded on the server. */
export function runMdxOnFacts(
  cubeId: string,
  query: string,
  data: CubeIndex | readonly CubeFact[],
  opts?: ExecuteQueryOptions,
): CubeRun {
  const cube = getCube(cubeId);
  if (!cube) {
    return { ok: false, error: `Unbekannter Cube „[${cubeId}]“. Bekannte Cubes: ${knownCubeList()}.` };
  }
  try {
    return { ok: true, result: executeMdx(cube, data, parseMdx(query), opts) };
  } catch (e) {
    return { ok: false, error: e instanceof MdxQueryError ? e.message : String(e) };
  }
}
