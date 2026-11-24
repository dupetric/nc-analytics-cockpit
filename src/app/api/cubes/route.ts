import { NextResponse } from "next/server";
import { getUser } from "@/lib/auth";
import { CUBES } from "@/lib/cube/cubes";
import { cubeListEntry } from "@/lib/cube/api";

import { ensureCubes } from "@/lib/cube/definition-store";

export const runtime = "nodejs";

/**
 * GET /api/cubes – lists all cubes known to the engine.
 *
 * Login required (metadata is team-independent, so any authenticated user may
 * list it). Response body: `{ cubes: CubeListEntry[] }` with id/label/
 * description + dimension/measure keys – no team data involved.
 */
export async function GET() {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });
  await ensureCubes();

  return NextResponse.json({ cubes: CUBES.map(cubeListEntry) });
}
