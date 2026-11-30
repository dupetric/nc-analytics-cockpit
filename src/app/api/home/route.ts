import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getUser } from "@/lib/auth";
import { loadHome, saveHome } from "@/lib/dashboard/home";
import { dashboardTileSchema } from "@/lib/dashboard/store";
import { loadViewReport } from "@/lib/report/reader";

export const runtime = "nodejs";

const updateSchema = z.object({ tiles: z.array(dashboardTileSchema).max(24) });

/**
 * PUT /api/home – the arrangement of the signed-in person's own start page.
 * Only ever writes the caller's own layout (keyed by the session `sub`); a report
 * that is new on the page must be published and visible to the caller. UI only:
 * not part of the API v1 / MCP surface (write functions need approval there).
 */
export async function PUT(req: NextRequest) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });

  const parsed = updateSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Ungültige Eingabe." }, { status: 400 });

  const known = new Set((await loadHome(user.sub)).map((t) => t.report));
  for (const tile of parsed.data.tiles) {
    if (known.has(tile.report)) continue;
    if (!(await loadViewReport(user, tile.report))) {
      return NextResponse.json({ error: "Dieser Report ist nicht veröffentlicht oder für dich nicht sichtbar." }, { status: 400 });
    }
  }

  await saveHome(user.sub, parsed.data.tiles);
  console.log(JSON.stringify({ event: "home_saved", sub: user.sub, tiles: parsed.data.tiles.length }));
  return NextResponse.json({ ok: true });
}
