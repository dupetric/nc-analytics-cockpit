import { NextResponse, type NextRequest } from "next/server";
import { auditLogsToCsv, clampAuditLimit, listAuditLogs } from "@/lib/audit";
import { getUser } from "@/lib/auth";
import { isAdmin } from "@/lib/roles";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const user = await getUser();
  if (!user || !isAdmin(user.role)) {
    return NextResponse.json({ error: "Kein Zugriff" }, { status: 403 });
  }

  const sp = req.nextUrl.searchParams;
  const action = sp.get("action")?.trim() || undefined;
  const limit = clampAuditLimit(sp.get("limit") ?? undefined);
  const format = sp.get("format")?.trim().toLowerCase() === "csv" ? "csv" : "json";

  const entries = await listAuditLogs({ action, limit });

  if (format === "csv") {
    return new NextResponse(auditLogsToCsv(entries), {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": 'attachment; filename="audit-logs.csv"',
        "Cache-Control": "no-store",
      },
    });
  }

  return NextResponse.json({ entries });
}
