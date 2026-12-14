import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getUser } from "@/lib/auth";
import { isBuiltinCube } from "@/lib/cube/builtin";
import { getCube } from "@/lib/cube/cubes";
import { deleteDefinition, ensureCubes, loadDefinition, saveDefinition } from "@/lib/cube/definition-store";
import { canEditReportsInAny, isAdmin } from "@/lib/roles";

export const runtime = "nodejs";

const renameSchema = z.object({
  label: z.string().trim().min(1, "Der Cube braucht einen Namen.").max(80, "Maximal 80 Zeichen."),
});

async function requireEditor() {
  const user = await getUser();
  if (!user) return { error: NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 }) };
  if (!isAdmin(user.role) && !canEditReportsInAny(user, user.teams)) {
    return { error: NextResponse.json({ error: "Keine Berechtigung, Cubes zu ändern." }, { status: 403 }) };
  }
  return { user };
}

/**
 * GET /api/cubes/{cubeId} – shortcut alias for the full metadata endpoint
 * (`.../metadata` is canonical; this keeps the bare `{cubeId}` from the
 * project brief working without duplicating the payload logic).
 */
export async function GET(req: NextRequest, ctx: { params: Promise<{ cubeId: string }> }) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });
  await ensureCubes();

  const { cubeId } = await ctx.params;
  if (!getCube(cubeId)) return NextResponse.json({ error: `Unbekannter Cube „[${cubeId}]“.` }, { status: 404 });

  return NextResponse.redirect(new URL(`/api/cubes/${encodeURIComponent(cubeId)}/metadata`, req.url));
}

/** PUT /api/cubes/{cubeId} – renames a non-builtin cube's label. */
export async function PUT(req: NextRequest, ctx: { params: Promise<{ cubeId: string }> }) {
  const auth = await requireEditor();
  if (auth.error) return auth.error;

  const { cubeId } = await ctx.params;
  if (isBuiltinCube(cubeId)) return NextResponse.json({ error: "Mitgelieferte Cubes können nicht umbenannt werden." }, { status: 400 });

  const def = await loadDefinition(cubeId);
  if (!def) return NextResponse.json({ error: `Unbekannter Cube „[${cubeId}]“.` }, { status: 404 });

  const parsed = renameSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Ungültige Eingabe." }, { status: 400 });
  }

  const { builtin: _b, updatedAt: _u, updatedBy: _by, ...cubeDef } = def;
  void _b;
  void _u;
  void _by;
  await saveDefinition({ ...cubeDef, label: parsed.data.label }, auth.user.name);
  await ensureCubes();
  console.log(JSON.stringify({ event: "cube_renamed", sub: auth.user.sub, id: cubeId, label: parsed.data.label }));
  return NextResponse.json({ ok: true, id: cubeId, label: parsed.data.label });
}

/** DELETE /api/cubes/{cubeId} – deletes a non-builtin cube definition (and its unshared source). */
export async function DELETE(_req: NextRequest, ctx: { params: Promise<{ cubeId: string }> }) {
  const auth = await requireEditor();
  if (auth.error) return auth.error;

  const { cubeId } = await ctx.params;
  if (isBuiltinCube(cubeId)) return NextResponse.json({ error: "Mitgelieferte Cubes können nicht gelöscht werden." }, { status: 400 });

  const def = await loadDefinition(cubeId);
  if (!def) return NextResponse.json({ error: `Unbekannter Cube „[${cubeId}]“.` }, { status: 404 });

  await deleteDefinition(cubeId);
  await ensureCubes();
  console.log(JSON.stringify({ event: "cube_deleted", sub: auth.user.sub, id: cubeId }));
  return NextResponse.json({ ok: true });
}
