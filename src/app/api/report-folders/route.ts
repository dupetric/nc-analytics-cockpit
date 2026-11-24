import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getUser } from "@/lib/auth";
import { getCube } from "@/lib/cube/cubes";
import { ensureCubes } from "@/lib/cube/definition-store";
import { createFolder } from "@/lib/report/folders";
import { canEditReportsInAny } from "@/lib/roles";

export const runtime = "nodejs";

const bodySchema = z.object({ cube: z.string().min(1).max(120), name: z.string().trim().min(1, "Der Ordner braucht einen Namen.").max(80) });

/** POST /api/report-folders – creates a folder inside a cube. For everyone who may build reports. */
export async function POST(req: NextRequest) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });
  if (!canEditReportsInAny(user, user.teams)) return NextResponse.json({ error: "Keine Berechtigung, Ordner anzulegen." }, { status: 403 });

  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Ungültige Eingabe." }, { status: 400 });

  await ensureCubes();
  if (!getCube(parsed.data.cube)) return NextResponse.json({ error: "Diesen Cube gibt es nicht." }, { status: 400 });

  const folder = await createFolder(parsed.data.cube, parsed.data.name);
  console.log(JSON.stringify({ event: "report_folder_created", sub: user.sub, id: folder.id, cube: folder.cube }));
  return NextResponse.json({ folder }, { status: 201 });
}
