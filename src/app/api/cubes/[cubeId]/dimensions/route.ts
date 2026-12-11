import { NextResponse, type NextRequest } from "next/server";
import { getUser } from "@/lib/auth";
import { getCube } from "@/lib/cube/cubes";
import { dimensionInfo, logicalDimensionsInfo } from "@/lib/cube/api";

import { ensureCubes } from "@/lib/cube/definition-store";

export const runtime = "nodejs";

/** GET /api/cubes/{cubeId}/dimensions – dimensions of one cube (schema only). */
export async function GET(_req: NextRequest, ctx: { params: Promise<{ cubeId: string }> }) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });
  await ensureCubes();

  const { cubeId } = await ctx.params;
  const cube = getCube(cubeId);
  if (!cube) return NextResponse.json({ error: `Unbekannter Cube „[${cubeId}]“.` }, { status: 404 });

  return NextResponse.json({
    id: cube.id,
    label: cube.label,
    dimensions: cube.dimensions.map(dimensionInfo),
    logicalDimensions: logicalDimensionsInfo(cube),
  });
}
