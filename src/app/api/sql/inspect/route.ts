import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getUser } from "@/lib/auth";
import { cubeQueryAnySchema } from "@/lib/cube/query";
import { canEditReportsInAny, isAdmin } from "@/lib/roles";
import { inspectBuilderSqlForViewer } from "@/lib/sql/inspect";

export const runtime = "nodejs";

const bodySchema = z.object({
  cube: z.string().min(1).max(120),
  query: cubeQueryAnySchema,
});

/**
 * POST /api/sql/inspect – returns both the compiled ClickHouse OLAP SQL and
 * an idiomatic curated-view SQL query for a Visual Builder query ("View SQL" +
 * one-way "Open in SQL Editor" fork).
 */
export async function POST(req: NextRequest) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });
  if (!isAdmin(user.role) && !canEditReportsInAny(user, user.teams)) {
    return NextResponse.json({ error: "Keine Berechtigung." }, { status: 403 });
  }

  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? "Ungültige Eingabe." },
      { status: 400 },
    );
  }

  const res = await inspectBuilderSqlForViewer(user, parsed.data.cube, parsed.data.query);
  if (!res.ok) {
    return NextResponse.json({ error: res.error }, { status: 422 });
  }

  return NextResponse.json(res);
}
