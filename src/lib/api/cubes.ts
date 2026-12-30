import { z } from "zod";
import { cubeListEntry, cubeMetadata, type CubeListEntry, type CubeMetadataResponse } from "../cube/api";
import { CUBES, getCube } from "../cube/cubes";
import { ensureCubes } from "../cube/definition-store";
import type { CubeResult } from "../cube/engine";
import type { ExecutorMeta } from "../cube/exec";
import type { CubeIndexResult } from "../cube/live-facts";
import { cubeQueryAnySchema } from "../cube/query";
import { runCubeForViewer } from "../cube/resolve";
import type { CubeDef } from "../cube/schema";
import { ApiError, assertTokenScope, type ApiContext } from "./data";

/*
 * Shared read-only Cube service for `/api/v1/cubes*` and `/mcp` (Issue #10 / M5).
 * Enforces `assertTokenScope(ctx, "cubes")` in every entry point and delegates
 * execution to `runCubeForViewer(ctx.user, ...)` so UI, REST API and MCP share
 * identical cube scope and per-person access rules.
 */

export type ApiCubeListEntry = CubeListEntry & {
  perPerson?: boolean;
};

export type ApiCubeQueryResponse = {
  result: CubeResult;
  source?: CubeIndexResult["source"];
  sourceLabel?: string;
  asOf?: string;
  meta?: ExecutorMeta;
  pageLine?: string;
};

const cubeQueryInputSchema = z.object({
  cube: z.string().trim().min(1, "Cube-ID fehlt.").max(120),
  query: cubeQueryAnySchema,
});

export function toApiCubeListEntry(cube: CubeDef): ApiCubeListEntry {
  return {
    ...cubeListEntry(cube),
    ...(cube.perPerson ? { perPerson: true } : {}),
  };
}

export async function listCubesForApi(ctx: ApiContext): Promise<{ cubes: ApiCubeListEntry[] }> {
  assertTokenScope(ctx, "cubes");
  await ensureCubes();
  return {
    cubes: CUBES.map(toApiCubeListEntry),
  };
}

export async function getCubeMetadataForApi(ctx: ApiContext, cubeId: string): Promise<CubeMetadataResponse> {
  assertTokenScope(ctx, "cubes");
  await ensureCubes();
  const id = cubeId.trim();
  const cube = id ? getCube(id) : undefined;
  if (!cube) {
    throw new ApiError(404, `Unbekannter Cube „[${cubeId}]“.`);
  }
  return cubeMetadata(cube);
}

export async function queryCubeForApi(ctx: ApiContext, input: unknown): Promise<ApiCubeQueryResponse> {
  assertTokenScope(ctx, "cubes");
  const parsed = cubeQueryInputSchema.safeParse(input);
  if (!parsed.success) {
    const detail = parsed.error.issues[0]?.message ?? "cube und query erforderlich.";
    throw new ApiError(400, `Ungültige Eingabe: ${detail}`);
  }

  await ensureCubes();
  const cubeDef = getCube(parsed.data.cube);
  if (!cubeDef) {
    throw new ApiError(404, `Unbekannter Cube „[${parsed.data.cube}]“.`);
  }

  const answer = await runCubeForViewer(ctx.user, parsed.data.cube, parsed.data.query);
  if (!answer.ok) {
    if (answer.errorCode === "E_SCOPE") {
      throw new ApiError(403, answer.error);
    }
    throw new ApiError(400, answer.error);
  }

  return {
    result: answer.result,
    ...(answer.source !== undefined ? { source: answer.source } : {}),
    ...(answer.sourceLabel !== undefined ? { sourceLabel: answer.sourceLabel } : {}),
    ...(answer.asOf !== undefined ? { asOf: answer.asOf } : {}),
    ...(answer.meta !== undefined ? { meta: answer.meta } : {}),
    ...(answer.pageLine !== undefined ? { pageLine: answer.pageLine } : {}),
  };
}

export const listCubesForUser = listCubesForApi;
export const getCubeMetadataForUser = getCubeMetadataForApi;
export const queryCubeForUser = queryCubeForApi;
