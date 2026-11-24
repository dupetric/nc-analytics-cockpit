import { NextResponse, type NextRequest } from "next/server";
import { getUser } from "@/lib/auth";
import { getCube } from "@/lib/cube/cubes";
import { cubeMetadata } from "@/lib/cube/api";

import { ensureCubes } from "@/lib/cube/definition-store";

export const runtime = "nodejs";

/**
 * GET /api/cubes/{cubeId}/metadata – full cube schema: dimensions (with
 * members/memberLabels) and measures (aggregate, decimals, calculated
 * expressions). This is what a report builder needs to render its dimension /
 * measure browser dynamically – no hard-coded list in the frontend.
 */
export async function GET(_req: NextRequest, ctx: { params: Promise<{ cubeId: string }> }) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });
  await ensureCubes();

  const { cubeId } = await ctx.params;
  const cube = getCube(cubeId);
  if (!cube) return NextResponse.json({ error: `Unbekannter Cube „[${cubeId}]“.` }, { status: 404 });

  return NextResponse.json(cubeMetadata(cube));
}
