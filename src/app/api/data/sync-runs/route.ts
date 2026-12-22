import { NextResponse, type NextRequest } from "next/server";
import { getUser } from "@/lib/auth";
import { isAdmin } from "@/lib/roles";
import { loadMappingData } from "@/lib/cube/mapping-data";
import { getSyncJob, listSyncJobs, listSyncRuns } from "@/lib/sync/queue";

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
  if (sp.has("jobId")) {
    const id = Number(sp.get("jobId"));
    if (!Number.isSafeInteger(id) || id < 1) return NextResponse.json({error:"Ungültige Job-ID."},{status:400});
    const job = await getSyncJob(id);
    if (!job) return NextResponse.json({error:"Import nicht gefunden."},{status:404});
    const cube = sp.get("cubeId");
    if (cube && job.status === "succeeded") {
      const mapping = await loadMappingData(user, cube);
      if (!mapping || mapping.definition.source !== job.targetId)
        return NextResponse.json({error:"Zuordnung wurde geändert."},{status:409});
      return NextResponse.json({ job, source:mapping.source, preview:mapping.preview });
    }
    return NextResponse.json({job});
  }
  const sourceId = sp.get("sourceId")?.trim() || undefined;
  const limitRaw = Number.parseInt(sp.get("limit") ?? "25", 10);
  const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(100, limitRaw)) : 25;

  const [runs, jobs] = await Promise.all([
    listSyncRuns({ ...(sourceId ? { sourceId } : {}), limit }),
    listSyncJobs({ limit: 200 }),
  ]);

  return NextResponse.json({ runs, jobs });
}
