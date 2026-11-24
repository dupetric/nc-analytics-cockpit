import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getUser } from "@/lib/auth";
import { applyEdit, listReportDefinitions, saveReportDefinition } from "@/lib/report/editor/store";
import { deleteFolder, loadFolder, updateFolder } from "@/lib/report/folders";
import { canEditReportsInAny, ROLES } from "@/lib/roles";

export const runtime = "nodejs";

const updateSchema = z.object({
  name: z.string().trim().min(1, "Der Ordner braucht einen Namen.").max(80).optional(),
  /** Data access roles: only people with one of these roles see the folder. Empty = everyone. */
  roles: z.array(z.enum(ROLES)).max(ROLES.length).optional(),
});

async function editor() {
  const user = await getUser();
  if (!user) return { error: NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 }) };
  if (!canEditReportsInAny(user, user.teams)) return { error: NextResponse.json({ error: "Keine Berechtigung, Ordner zu ändern." }, { status: 403 }) };
  return { user };
}

/** PUT /api/report-folders/{id} – new name and/or data access roles. */
export async function PUT(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const auth = await editor();
  if (auth.error) return auth.error;
  const { id } = await ctx.params;

  const parsed = updateSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Ungültige Eingabe." }, { status: 400 });

  const folder = await updateFolder(id, parsed.data);
  if (!folder) return NextResponse.json({ error: "Ordner nicht gefunden." }, { status: 404 });
  console.log(JSON.stringify({ event: "report_folder_updated", sub: auth.user.sub, id, roles: folder.roles }));
  return NextResponse.json({ folder });
}

/** DELETE /api/report-folders/{id} – removes the folder; its reports move to the top level of the cube. */
export async function DELETE(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const auth = await editor();
  if (auth.error) return auth.error;
  const { id } = await ctx.params;
  if (!(await loadFolder(id))) return NextResponse.json({ error: "Ordner nicht gefunden." }, { status: 404 });

  const inside = (await listReportDefinitions()).filter((d) => d.folder === id);
  for (const def of inside) {
    await saveReportDefinition(applyEdit(def, { folder: null, description: def.description ?? "", userSub: def.updatedBySub }));
  }
  await deleteFolder(id);
  console.log(JSON.stringify({ event: "report_folder_deleted", sub: auth.user.sub, id, reports: inside.length }));
  return NextResponse.json({ ok: true });
}
