import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getUser } from "@/lib/auth";
import { dashboardFilterConfigSchema } from "@/lib/dashboard/filters";
import { loadSpace, SPACE_ID, spaceOpenFor } from "@/lib/dashboard/spaces";
import { dashboardTileSchema, deleteDashboard, loadDashboard, saveDashboard } from "@/lib/dashboard/store";
import { loadViewReport } from "@/lib/report/reader";
import { canEditReportsInAny } from "@/lib/roles";

export const runtime = "nodejs";

const updateSchema = z.object({
  title: z.string().trim().min(1).max(160).optional(),
  description: z.string().max(400).optional(),
  tiles: z.array(dashboardTileSchema).max(24).optional(),
  /** Moves the dashboard into a space; null takes it out (top level). */
  space: z.string().regex(SPACE_ID).nullable().optional(),
  /** Global dashboard filter bar settings & defaults. */
  filters: dashboardFilterConfigSchema.optional(),
});

async function editor() {
  const user = await getUser();
  if (!user) return { error: NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 }) };
  if (!canEditReportsInAny(user, user.teams)) return { error: NextResponse.json({ error: "Keine Berechtigung, Dashboards zu ändern." }, { status: 403 }) };
  return { user };
}

/** PUT /api/dashboards/{slug} – title, description, the arrangement of the reports and the space. */
export async function PUT(req: NextRequest, ctx: { params: Promise<{ slug: string }> }) {
  const auth = await editor();
  if (auth.error) return auth.error;
  const { slug } = await ctx.params;
  const current = await loadDashboard(slug);
  if (!current) return NextResponse.json({ error: "Dashboard nicht gefunden." }, { status: 404 });
  if (current.space && !spaceOpenFor(auth.user, await loadSpace(current.space))) {
    return NextResponse.json({ error: "Keine Berechtigung für dieses Dashboard." }, { status: 403 });
  }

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

  const { space, ...content } = parsed.data;
  if (space) {
    const targetSpace = await loadSpace(space);
    if (!targetSpace) return NextResponse.json({ error: "Diesen Space gibt es nicht mehr." }, { status: 400 });
    if (!spaceOpenFor(auth.user, targetSpace)) {
      return NextResponse.json({ error: "Keine Berechtigung für diesen Space." }, { status: 403 });
    }
  }

  // moving a dashboard is not a change of the dashboard itself: "Updated" stays as it is
  const changed = Object.keys(content).length > 0;
  await saveDashboard({
    ...current,
    ...content,
    space: space === undefined ? current.space : (space ?? undefined),
    updatedAt: changed ? new Date().toISOString() : current.updatedAt,
  });
  return NextResponse.json({ ok: true });
}

/** DELETE /api/dashboards/{slug} – removes the dashboard; its reports stay. */
export async function DELETE(_req: NextRequest, ctx: { params: Promise<{ slug: string }> }) {
  const auth = await editor();
  if (auth.error) return auth.error;
  const { slug } = await ctx.params;
  const current = await loadDashboard(slug);
  if (current?.space && !spaceOpenFor(auth.user, await loadSpace(current.space))) {
    return NextResponse.json({ error: "Keine Berechtigung für dieses Dashboard." }, { status: 403 });
  }
  await deleteDashboard(slug);
  console.log(JSON.stringify({ event: "dashboard_deleted", sub: auth.user.sub, slug }));
  return NextResponse.json({ ok: true });
}
