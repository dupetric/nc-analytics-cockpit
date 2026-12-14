import { NextResponse, type NextRequest } from "next/server";
import { getUser } from "@/lib/auth";
import { isBuiltinCube } from "@/lib/cube/builtin";
import { SAMPLE_SOURCE } from "@/lib/cube/dataset";
import { emptySourceTable, listDefinitions, loadDefinition } from "@/lib/cube/definition-store";
import { canEditReportsInAny, isAdmin } from "@/lib/roles";

export const runtime = "nodejs";

/** POST /api/cubes/{cubeId}/empty – deletes all data rows of a non-builtin cube's unshared source table. */
export async function POST(_req: NextRequest, ctx: { params: Promise<{ cubeId: string }> }) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });
  if (!isAdmin(user.role) && !canEditReportsInAny(user, user.teams)) {
    return NextResponse.json({ error: "Keine Berechtigung, Cubes zu leeren." }, { status: 403 });
  }

  const { cubeId } = await ctx.params;
  if (isBuiltinCube(cubeId)) return NextResponse.json({ error: "Mitgelieferte Cubes können nicht geleert werden." }, { status: 400 });

  const def = await loadDefinition(cubeId);
  if (!def) return NextResponse.json({ error: `Unbekannter Cube „[${cubeId}]“.` }, { status: 404 });

  const defs = await listDefinitions();
  if (def.source === SAMPLE_SOURCE.id || defs.filter((d) => d.source === def.source).length > 1) {
    return NextResponse.json(
      { error: "Die Datenquelle wird von mehreren Cubes verwendet und kann nicht geleert werden." },
      { status: 400 },
    );
  }

  const emptied = await emptySourceTable(def.source);
  if (!emptied) return NextResponse.json({ error: "Die Datenquelle dieses Cubes wurde nicht gefunden." }, { status: 404 });

  console.log(JSON.stringify({ event: "cube_emptied", sub: user.sub, id: cubeId, source: def.source }));
  return NextResponse.json({ ok: true });
}
