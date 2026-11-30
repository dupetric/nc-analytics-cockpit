import { NextResponse } from "next/server";
import { getUser } from "@/lib/auth";
import { listSourceCubeLinks } from "@/lib/cube/source-links";
import { isAdmin } from "@/lib/roles";

export const runtime = "nodejs";

/**
 * GET /api/data/cubes/links – which cube (if any) belongs to which saved
 * API source (admin only): { cubeId, cubeLabel, sourceId, sourceKey,
 * sourceName, kind, asOf, rowCount, importedBy } per link. The sources UI uses
 * this to show the linked cube and the state of its last import per source.
 */
export async function GET() {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });
  if (!isAdmin(user.role)) return NextResponse.json({ error: "Kein Zugriff" }, { status: 403 });
  return NextResponse.json(await listSourceCubeLinks());
}
