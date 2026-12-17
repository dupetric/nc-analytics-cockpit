import { NextResponse } from "next/server";
import { getUser } from "@/lib/auth";
import { canEditReportsInAny, isAdmin } from "@/lib/roles";
import { listSqlSchemaForViewer } from "@/lib/sql/sandbox";

export const runtime = "nodejs";

/**
 * GET /api/sql/schema – returns the authorized curated ClickHouse views and
 * typed columns visible to the caller's sandbox role (for the SQL Schema Browser).
 */
export async function GET() {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });
  if (!isAdmin(user.role) && !canEditReportsInAny(user, user.teams)) {
    return NextResponse.json(
      { error: "Nur Berichts-Editor*innen und Admins können das SQL-Schema einsehen." },
      { status: 403 },
    );
  }

  try {
    const schema = await listSqlSchemaForViewer(user);
    return NextResponse.json({
      configured: schema.configured,
      database: schema.database,
      personalTeams: schema.scope.personalTeams,
      views: schema.views,
    });
  } catch (err) {
    console.error(JSON.stringify({ event: "sql.schema.failed", sub: user.sub, error: String(err) }));
    return NextResponse.json(
      { error: "Das SQL-Schema konnte nicht geladen werden." },
      { status: 500 },
    );
  }
}
