import { NextResponse, type NextRequest } from "next/server";
import { getUser } from "@/lib/auth";
import { isAdmin } from "@/lib/roles";
import { listSyncJobs, listSyncRuns } from "@/lib/sync/queue";

export const runtime = "nodejs";

/**
 * GET /api/data/sync-runs – returns recent sync run history and active/recent
 * background sync queue jobs (admin only).
 */
export async function GET(req: NextRequest) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });
  if (!isAdmin(user.role)) return NextResponse.json({ error: "Nur Admins können Sync-Logs einsehen." }, { status: 403 });

  const sp = req.nextUrl.searchParams;
  const sourceId = sp.get("sourceId")?.trim() || undefined;
  const limitRaw = Number.parseInt(sp.get("limit") ?? "25", 10);
  const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(100, limitRaw)) : 25;

  const [runs, jobs] = await Promise.all([
    listSyncRuns({ ...(sourceId ? { sourceId } : {}), limit }),
    listSyncJobs({ limit: 20 }),
  ]);

  return NextResponse.json({ runs, jobs });
}
