import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getUser } from "@/lib/auth";
import { homeTileSchema, loadHome, MAX_HOME_TILES, saveHome } from "@/lib/dashboard/home";
import { widgetOf } from "@/lib/dashboard/home-sections";
import { loadViewReport } from "@/lib/report/reader";

export const runtime = "nodejs";

const updateSchema = z.object({
  tiles: z.array(homeTileSchema).max(MAX_HOME_TILES),
});

/**
 * PUT /api/home – the arrangement of the signed-in person's own start page: its
 * tiles, reports and widgets ("@<key>", see home-sections.ts) on one grid.
 * Only ever writes the caller's own layout (keyed by the session `sub`); a report
 * that is new on the page must be published and visible to the caller, a widget
 * may appear only once. UI only: not part of the API v1 / MCP surface (write
 * functions need approval there).
 */
export async function PUT(req: NextRequest) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });

  const parsed = updateSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Ungültige Eingabe." }, { status: 400 });
  const { tiles } = parsed.data;

  const widgets = tiles.filter((t) => widgetOf(t.report)).map((t) => t.report);
  if (new Set(widgets).size !== widgets.length) {
    return NextResponse.json({ error: "Ein Widget kann nur einmal auf der Startseite stehen." }, { status: 400 });
  }

  const current = await loadHome(user.sub);
  const known = new Set(current.tiles.map((t) => t.report));
  for (const tile of tiles) {
    if (known.has(tile.report) || widgetOf(tile.report)) continue;
    if (!(await loadViewReport(user, tile.report))) {
      return NextResponse.json({ error: "Dieser Report ist nicht veröffentlicht oder für dich nicht sichtbar." }, { status: 400 });
    }
  }

  await saveHome(user.sub, { tiles });
  console.log(JSON.stringify({ event: "home_saved", sub: user.sub, tiles: tiles.length, widgets: widgets.length }));
  return NextResponse.json({ ok: true });
}
