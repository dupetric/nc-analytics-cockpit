import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getUser } from "@/lib/auth";
import { isAdmin } from "@/lib/roles";
import { enqueueSyncJob } from "@/lib/sync/queue";
import { enqueueDueScheduledSyncs, processNextSyncJob } from "@/lib/sync/runner";

export const runtime = "nodejs";

const bodySchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("enqueue"),
    targetId: z.string().regex(/^[a-z0-9-]{1,60}$/),
    forceMcpMode: z.enum(["llm", "recipe"]).optional(),
  }),
  z.object({
    action: z.literal("triggerDue"),
    runNow: z.boolean().optional(),
  }),
]);

/**
 * POST /api/data/sync-jobs – admin endpoint to enqueue background sync jobs or
 * trigger due schedules on demand.
 */
export async function POST(req: NextRequest) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });
  if (!isAdmin(user.role)) return NextResponse.json({ error: "Nur Admins können Sync-Jobs steuern." }, { status: 403 });

  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Ungültige Job-Anfrage." }, { status: 400 });
  }

  if (parsed.data.action === "enqueue") {
    const { job, deduplicated } = await enqueueSyncJob({
      targetType: "cube_source",
      targetId: parsed.data.targetId,
      triggerKind: "api",
      requestedBy: user.name,
      options: parsed.data.forceMcpMode ? { forceMcpMode: parsed.data.forceMcpMode } : {},
    });
    return NextResponse.json({ ok: true, job, deduplicated }, { status: 202 });
  }

  const scheduled = await enqueueDueScheduledSyncs();
  let processed = 0;
  if (parsed.data.runNow) {
    while (processed < 10) {
      const done = await processNextSyncJob(`api-${user.sub}`);
      if (!done) break;
      processed += 1;
    }
  }
  return NextResponse.json({ ok: true, ...scheduled, processed });
}
