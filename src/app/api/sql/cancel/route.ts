import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getUser } from "@/lib/auth";
import { canEditReportsInAny, isAdmin } from "@/lib/roles";
import { cancelSqlQueryForViewer } from "@/lib/sql/execute";

export const runtime = "nodejs";

const bodySchema = z.object({
  queryId: z.string().min(8).max(64),
});

/**
 * POST /api/sql/cancel – cancels an in-flight sandboxed SQL query via
 * ClickHouse `KILL QUERY`, scoped strictly to the caller's own queryId (or admin).
 */
export async function POST(req: NextRequest) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });
  if (!isAdmin(user.role) && !canEditReportsInAny(user, user.teams)) {
    return NextResponse.json({ error: "Keine Berechtigung." }, { status: 403 });
  }

  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Ungültige queryId." }, { status: 400 });
  }

  const res = await cancelSqlQueryForViewer(user, parsed.data.queryId);
  return NextResponse.json(res);
}
