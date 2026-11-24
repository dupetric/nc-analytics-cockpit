/**
 * MDX-subset evaluator – kept for old reports and the "Quelltext" tab.
 *
 * The parsed MDX query is mapped onto a structured query (`fromMdx`) and run by
 * the one cube engine (`engine.ts`), so MDX text and the report builder can never
 * disagree about a number.
 */

import { executeQuery, type CubeResult, type CubeResultRow } from "./engine";
import type { MdxQuery } from "./mdx";
import { fromMdx } from "./query";
import type { CubeDef, CubeFact } from "./schema";

export type { CubeResult, CubeResultRow };

/** Validates the query against the cube schema and runs it. Throws `MdxQueryError`. */
export function executeMdx(cube: CubeDef, facts: CubeFact[], q: MdxQuery): CubeResult {
  return executeQuery(cube, facts, fromMdx(q));
}
