import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getUser } from "@/lib/auth";
import { cubeErrorHttpStatus } from "@/lib/cube/exec";
import { cubeQueryAnySchema } from "@/lib/cube/query";
import { runCubeForViewer } from "@/lib/cube/resolve";

export const runtime = "nodejs";

const bodySchema = z.object({
  cube: z.string().min(1).max(120),
  query: cubeQueryAnySchema,
});

/**
 * POST /api/cubes/query – runs a structured cube query.
 *
 * This is what the report builder calls for its live result. The query runs on the
 * server with the caller's rights (`cubeScope`): per-person cubes only return the
 * rows of teams in which the caller may see per-person data. Which teams a report
 * shows is part of the query itself (filter on the "Team" dimension). The response
 * holds the result grid only.
 */
export async function POST(req: NextRequest) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });

  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Ungültige Eingabe." }, { status: 400 });
  }
  const { cube, query } = parsed.data;

  const answer = await runCubeForViewer(user, cube, query);
  if (!answer.ok) {
    return NextResponse.json(
      { error: answer.error, ...(answer.errorCode ? { code: answer.errorCode } : {}) },
      { status: cubeErrorHttpStatus(answer.errorCode) },
    );
  }

  console.log(JSON.stringify({ event: "cube_query", sub: user.sub, cube, executor: answer.meta?.source ?? "memory", rows: answer.result.rows.length }));
  return NextResponse.json({
    result: answer.result,
    source: answer.source,
    sourceLabel: answer.sourceLabel,
    asOf: answer.asOf,
    ...(answer.meta ? { meta: answer.meta } : {}),
    ...(answer.pageLine ? { pageLine: answer.pageLine } : {}),
  });
}
