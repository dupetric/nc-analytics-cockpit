import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getUser } from "@/lib/auth";
import { dashboardTileSchema, deleteDashboard, loadDashboard, saveDashboard } from "@/lib/dashboard/store";
import { loadViewReport } from "@/lib/report/reader";
import { canEditReportsInAny } from "@/lib/roles";

export const runtime = "nodejs";

const updateSchema = z.object({
  title: z.string().trim().min(1).max(160).optional(),
  description: z.string().max(400).optional(),
  tiles: z.array(dashboardTileSchema).max(24).optional(),
});

async function editor() {
  const user = await getUser();
  if (!user) return { error: NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 }) };
  if (!canEditReportsInAny(user, user.teams)) return { error: NextResponse.json({ error: "Keine Berechtigung, Dashboards zu ändern." }, { status: 403 }) };
  return { user };
}

/** PUT /api/dashboards/{slug} – title, description and the arrangement of the reports. */
export async function PUT(req: NextRequest, ctx: { params: Promise<{ slug: string }> }) {
  const auth = await editor();
  if (auth.error) return auth.error;
  const { slug } = await ctx.params;
  const current = await loadDashboard(slug);
  if (!current) return NextResponse.json({ error: "Dashboard nicht gefunden." }, { status: 404 });

  const parsed = updateSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Ungültige Eingabe." }, { status: 400 });

  // Only published reports the editor may see can be put on a dashboard
  if (parsed.data.tiles) {
    const known = new Set(current.tiles.map((t) => t.report));
    for (const tile of parsed.data.tiles) {
      if (known.has(tile.report)) continue;
      if (!(await loadViewReport(auth.user, tile.report))) {
        return NextResponse.json({ error: "Dieser Report ist nicht veröffentlicht oder für dich nicht sichtbar." }, { status: 400 });
      }
    }
  }

  await saveDashboard({ ...current, ...parsed.data, updatedAt: new Date().toISOString() });
  return NextResponse.json({ ok: true });
}

/** DELETE /api/dashboards/{slug} – removes the dashboard; its reports stay. */
export async function DELETE(_req: NextRequest, ctx: { params: Promise<{ slug: string }> }) {
  const auth = await editor();
  if (auth.error) return auth.error;
  const { slug } = await ctx.params;
  await deleteDashboard(slug);
  console.log(JSON.stringify({ event: "dashboard_deleted", sub: auth.user.sub, slug }));
  return NextResponse.json({ ok: true });
}
