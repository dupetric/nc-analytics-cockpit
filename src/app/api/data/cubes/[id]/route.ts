import { NextResponse, type NextRequest } from "next/server";
import { getUser } from "@/lib/auth";
import { isBuiltinCube } from "@/lib/cube/builtin";
import { cleanDefinitionInput, cubeDefinitionSchema, cubeFromDefinition, definitionError, definitionIssueText } from "@/lib/cube/definition";
import { deleteDefinition, loadDefinition, loadSourceTable, saveDefinition } from "@/lib/cube/definition-store";
import { parseCalcExpr } from "@/lib/cube/expr";
import { isAdmin } from "@/lib/roles";
import { invalidateSqlSandboxCache } from "@/lib/sql/sandbox";

export const runtime = "nodejs";

async function admin() {
  const user = await getUser();
  if (!user) return { error: NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 }) };
  if (!isAdmin(user.role)) return { error: NextResponse.json({ error: "Nur Admins können das Datenmodell ändern." }, { status: 403 }) };
  return { user };
}

/** PUT /api/data/cubes/{id} – saves the column mapping of a cube (admin only). */
export async function PUT(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const auth = await admin();
  if (auth.error) return auth.error;

  const { id } = await ctx.params;
  if (isBuiltinCube(id)) return NextResponse.json({ error: "Mitgelieferte Cubes können nicht geändert werden." }, { status: 400 });
  const current = await loadDefinition(id);
  if (!current) return NextResponse.json({ error: "Cube nicht gefunden." }, { status: 404 });

  // an unmapped column may carry an empty, invisible name: not a reason to refuse the save
  const body = cleanDefinitionInput(await req.json().catch(() => null));
  const parsed = cubeDefinitionSchema.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return NextResponse.json({ error: issue ? definitionIssueText(issue, body) : "Ungültige Eingabe." }, { status: 400 });
  }
  // id and source of a cube never change: reports and the stored file refer to them
  const def = { ...parsed.data, id, source: current.source };

  const table = await loadSourceTable(def.source);
  if (!table) return NextResponse.json({ error: "Die Quelle dieses Cubes fehlt." }, { status: 400 });
  const invalid = definitionError(def, table.info.columns);
  if (invalid) return NextResponse.json({ error: invalid }, { status: 400 });

  // formulas may only use + - * / and measures of this cube
  const cube = cubeFromDefinition(def);
  for (const c of def.calculated) {
    try {
      parseCalcExpr(c.formula, cube);
    } catch (e) {
      return NextResponse.json({ error: `Formel von „${c.label}“: ${e instanceof Error ? e.message : "ungültig"}` }, { status: 400 });
    }
  }

  await saveDefinition(def, auth.user.name);
  invalidateSqlSandboxCache();
  console.log(JSON.stringify({ event: "data_area_saved", sub: auth.user.sub, id }));
  return NextResponse.json({ ok: true });
}

/** DELETE /api/data/cubes/{id} – removes a cube and its uploaded file (admin only). */
export async function DELETE(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const auth = await admin();
  if (auth.error) return auth.error;
  const { id } = await ctx.params;
  if (isBuiltinCube(id)) return NextResponse.json({ error: "Mitgelieferte Cubes können nicht gelöscht werden." }, { status: 400 });
  await deleteDefinition(id);
  invalidateSqlSandboxCache();
  console.log(JSON.stringify({ event: "data_area_deleted", sub: auth.user.sub, id }));
  return NextResponse.json({ ok: true });
}
