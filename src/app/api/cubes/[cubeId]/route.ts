import { NextResponse, type NextRequest } from "next/server";
import { getUser } from "@/lib/auth";
import { getCube } from "@/lib/cube/cubes";

import { ensureCubes } from "@/lib/cube/definition-store";

export const runtime = "nodejs";

/**
 * GET /api/cubes/{cubeId} – shortcut alias for the full metadata endpoint
 * (`.../metadata` is canonical; this keeps the bare `{cubeId}` from the
 * project brief working without duplicating the payload logic).
 */
export async function GET(req: NextRequest, ctx: { params: Promise<{ cubeId: string }> }) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });
  await ensureCubes();

  const { cubeId } = await ctx.params;
  if (!getCube(cubeId)) return NextResponse.json({ error: `Unbekannter Cube „[${cubeId}]“.` }, { status: 404 });

  return NextResponse.redirect(new URL(`/api/cubes/${encodeURIComponent(cubeId)}/metadata`, req.url));
}
