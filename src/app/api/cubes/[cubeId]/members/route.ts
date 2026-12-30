import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getUser } from "@/lib/auth";
import { cubeErrorHttpStatus } from "@/lib/cube/exec";
import { cubeQueryAnySchema, parseQuerySpec, type AnyCubeQuery } from "@/lib/cube/query";
import { cubeMembersForViewer } from "@/lib/cube/resolve";

export const runtime = "nodejs";

const postSchema = z.object({
  query: cubeQueryAnySchema.optional(),
});

/**
 * GET /api/cubes/{cubeId}/members – the members of every dimension of a cube that
 * occur in the data the caller may see (for the filter pickers of the report
 * builder), plus:
 *   - v1 `hierarchies` & `properties`,
 *   - v2 `logicalDimensions` (hierarchies, levels with member counts, All member,
 *     `(none)` flags and relative time members) & `relativeMembers`,
 *   - optional `cascadingPageMembers` when `?query=<JSON>` is supplied.
 *
 * Same access rules (`cubeScope`) as running a query.
 */
export async function GET(req: NextRequest, ctx: { params: Promise<{ cubeId: string }> }) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });

  let query: AnyCubeQuery | undefined;
  const rawQuery = req.nextUrl.searchParams.get("query");
  if (rawQuery) {
    const parsed = parseQuerySpec(rawQuery, { allowV2: true });
    if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
    query = parsed.query;
  }

  const { cubeId } = await ctx.params;
  const answer = await cubeMembersForViewer(user, cubeId, query);
  if (!answer.ok) {
    return NextResponse.json(
      { error: answer.error, ...(answer.errorCode ? { code: answer.errorCode } : {}) },
      { status: cubeErrorHttpStatus(answer.errorCode) },
    );
  }
  return NextResponse.json({
    members: answer.members,
    hierarchies: answer.hierarchies,
    properties: answer.properties,
    logicalDimensions: answer.logicalDimensions,
    relativeMembers: answer.relativeMembers,
    ...(answer.cascadingPageMembers ? { cascadingPageMembers: answer.cascadingPageMembers } : {}),
  });
}

/**
 * POST /api/cubes/{cubeId}/members – same payload as GET, accepting `{ query }`
 * in the JSON body for cascading Nonempty page-filter options on larger v2 queries.
 */
export async function POST(req: NextRequest, ctx: { params: Promise<{ cubeId: string }> }) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });

  const parsed = postSchema.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Ungültige Eingabe." }, { status: 400 });
  }

  const { cubeId } = await ctx.params;
  const answer = await cubeMembersForViewer(user, cubeId, parsed.data.query);
  if (!answer.ok) {
    return NextResponse.json(
      { error: answer.error, ...(answer.errorCode ? { code: answer.errorCode } : {}) },
      { status: cubeErrorHttpStatus(answer.errorCode) },
    );
  }
  return NextResponse.json({
    members: answer.members,
    hierarchies: answer.hierarchies,
    properties: answer.properties,
    logicalDimensions: answer.logicalDimensions,
    relativeMembers: answer.relativeMembers,
    ...(answer.cascadingPageMembers ? { cascadingPageMembers: answer.cascadingPageMembers } : {}),
  });
}
