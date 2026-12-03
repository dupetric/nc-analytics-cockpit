import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getUser } from "@/lib/auth";
import { linkCubeToSource } from "@/lib/cube/link-source";
import { isAdmin } from "@/lib/roles";

export const runtime = "nodejs";

const bodySchema = z.object({ sourceKey: z.string().trim().min(1).max(64) });

/**
 * POST /api/data/cubes/{id}/source – makes the saved API source `sourceKey`
 * feed this existing cube (admin only; the cube picker of the Data Mapping
 * tab). Loads the source once; mappings of columns the source lacks are
 * dropped and returned as `removed`. Fetch errors are 422, a cube already fed
 * by another source 409.
 */
export async function POST(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
) {
  const user = await getUser();
  if (!user)
    return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });
  if (!isAdmin(user.role))
    return NextResponse.json(
      { error: "Nur Admins können das Datenmodell ändern." },
      { status: 403 },
    );

  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success)
    return NextResponse.json({ error: "Ungültige Eingabe." }, { status: 400 });
  const { id } = await ctx.params;

  try {
    const result = await linkCubeToSource(id, parsed.data.sourceKey, user.name);
    if (!result.ok) {
      console.log(
        JSON.stringify({
          event: "cube_link_failed",
          sub: user.sub,
          id,
          sourceKey: parsed.data.sourceKey,
          error: result.error,
        }),
      );
      return NextResponse.json(
        { error: result.error },
        { status: result.status },
      );
    }
    console.log(
      JSON.stringify({
        event: "cube_linked",
        sub: user.sub,
        id,
        sourceKey: parsed.data.sourceKey,
        removed: result.removed.length,
      }),
    );
    return NextResponse.json({ ok: true, removed: result.removed });
  } catch (err) {
    console.error(
      JSON.stringify({
        event: "cube_link_failed",
        sub: user.sub,
        id,
        error: String(err),
      }),
    );
    return NextResponse.json(
      { error: "Der Cube konnte nicht mit der Quelle verbunden werden." },
      { status: 422 },
    );
  }
}
