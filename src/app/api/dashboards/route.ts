import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getUser } from "@/lib/auth";
import { loadSpace, SPACE_ID } from "@/lib/dashboard/spaces";
import { saveDashboard, uniqueDashboardSlug } from "@/lib/dashboard/store";
import { canEditReportsInAny } from "@/lib/roles";

export const runtime = "nodejs";

const bodySchema = z.object({
  title: z.string().trim().min(1).max(160),
  /** The space the dashboard is created in (the page was opened inside it). */
  space: z.string().regex(SPACE_ID).optional(),
});

/** POST /api/dashboards – creates an empty dashboard, optionally inside a space. For everyone who may build reports. */
export async function POST(req: NextRequest) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });
  if (!canEditReportsInAny(user, user.teams)) return NextResponse.json({ error: "Keine Berechtigung, Dashboards anzulegen." }, { status: 403 });

  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Das Dashboard braucht einen Titel." }, { status: 400 });

  const space = parsed.data.space;
  if (space && !(await loadSpace(space))) return NextResponse.json({ error: "Diesen Space gibt es nicht mehr." }, { status: 400 });

  const now = new Date().toISOString();
  const slug = await uniqueDashboardSlug(parsed.data.title);
  await saveDashboard({ slug, title: parsed.data.title, description: "", tiles: [], space, ownerSub: user.sub, ownerName: user.name, createdAt: now, updatedAt: now });
  console.log(JSON.stringify({ event: "dashboard_created", sub: user.sub, slug }));
  return NextResponse.json({ slug }, { status: 201 });
}
