import { NextResponse, type NextRequest } from "next/server";
import { getUser } from "@/lib/auth";
import { cubeMembersForViewer } from "@/lib/cube/resolve";

export const runtime = "nodejs";

/**
 * GET /api/cubes/{cubeId}/members – the members of every dimension of a cube that
 * occur in the data the caller may see (for the filter pickers of the report
 * builder), plus the hierarchies of the time dimensions (years → months →
 * weeks) for the dimension browser. Same access rules as running a query.
 */
export async function GET(_req: NextRequest, ctx: { params: Promise<{ cubeId: string }> }) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });

  const { cubeId } = await ctx.params;
  const answer = await cubeMembersForViewer(user, cubeId);
  if (!answer.ok) return NextResponse.json({ error: answer.error }, { status: 400 });
  return NextResponse.json({ members: answer.members, hierarchies: answer.hierarchies, properties: answer.properties });
}
