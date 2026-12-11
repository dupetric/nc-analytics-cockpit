import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getUser } from "@/lib/auth";
import { DRILL_THROUGH_MAX_LIMIT } from "@/lib/cube/drillthrough";
import { cubeQuerySchema } from "@/lib/cube/query";
import { drillThroughForViewer } from "@/lib/cube/resolve";

export const runtime = "nodejs";

const coordSchema = z.object({
  dim: z.string().trim().min(1).max(80),
  member: z.string().min(1).max(200),
});

const bodySchema = z.object({
  cube: z.string().min(1).max(120),
  query: cubeQuerySchema,
  cell: z.object({
    rows: z.array(coordSchema).max(2).optional(),
    column: coordSchema.optional(),
    measure: z.string().trim().min(1).max(120).optional(),
  }),
  limit: z.number().int().min(1).max(DRILL_THROUGH_MAX_LIMIT).optional(),
});

/**
 * POST /api/cubes/drillthrough – returns the mapped source rows that contributed
 * to a specific cell (or row) of a cube query.
 *
 * Runs strictly on the server with the caller's rights (`cubeScope`), applies
 * the cube's row filter, query filters, cell coordinates and measure booking
 * date, and never exposes unmapped source columns.
 */
export async function POST(req: NextRequest) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });

  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Ungültige Eingabe." }, { status: 400 });
  }
  const { cube, query, cell, limit } = parsed.data;

  const answer = await drillThroughForViewer(user, cube, query, cell, limit);
  if (!answer.ok) return NextResponse.json({ error: answer.error }, { status: 400 });

  console.log(JSON.stringify({ event: "cube_drillthrough", sub: user.sub, cube, rows: answer.result.totalRows }));
  return NextResponse.json({ result: answer.result, sourceLabel: answer.sourceLabel });
}
