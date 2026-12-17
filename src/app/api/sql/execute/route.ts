import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getUser } from "@/lib/auth";
import { canEditReportsInAny, isAdmin } from "@/lib/roles";
import { executeSqlForViewer } from "@/lib/sql/execute";

export const runtime = "nodejs";

const bodySchema = z.object({
  sql: z.string().min(1, "SQL-Abfrage fehlt.").max(65_536, "SQL-Abfrage zu lang (max. 64 KiB)."),
  queryId: z.string().max(64).optional(),
  label: z.string().max(120).optional(),
});

/**
 * POST /api/sql/execute – executes a read-only ClickHouse SQL query strictly
 * inside the caller's isolated ClickHouse 24.8 sandbox (`cockpit_sql_profile`,
 * curated per-scope `SQL SECURITY DEFINER` views only).
 */
export async function POST(req: NextRequest) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });
  if (!isAdmin(user.role) && !canEditReportsInAny(user, user.teams)) {
    return NextResponse.json(
      { error: "Nur Berichts-Editor*innen und Admins können SQL-Abfragen ausführen." },
      { status: 403 },
    );
  }

  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? "Ungültige Eingabe." },
      { status: 400 },
    );
  }

  const { sql, queryId, label } = parsed.data;
  const result = await executeSqlForViewer(user, sql, { queryId, label });

  if (!result.ok) {
    const status =
      result.errorCode === "E_SQL_RATE_LIMIT"
        ? 429
        : result.errorCode === "E_SQL_FORBIDDEN"
          ? 403
          : result.errorCode === "E_SQL_UNCONFIGURED"
            ? 503
            : 422;
    return NextResponse.json(
      { ok: false, error: result.error, errorCode: result.errorCode, queryId: result.queryId },
      { status },
    );
  }

  return NextResponse.json(result);
}
