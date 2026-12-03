import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getUser } from "@/lib/auth";
import { spaceNameError } from "@/lib/dashboard/browse";
import { deleteSpace, listSpaces, renameSpace } from "@/lib/dashboard/spaces";
import { listDashboards, saveDashboard } from "@/lib/dashboard/store";
import { canEditReportsInAny } from "@/lib/roles";

export const runtime = "nodejs";

const updateSchema = z.object({ name: z.string() });

async function editor() {
  const user = await getUser();
  if (!user) return { error: NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 }) };
  if (!canEditReportsInAny(user, user.teams)) return { error: NextResponse.json({ error: "Keine Berechtigung, Spaces zu ändern." }, { status: 403 }) };
  return { user };
}

/** PUT /api/dashboard-spaces/{id} – a new name. */
export async function PUT(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const auth = await editor();
  if (auth.error) return auth.error;
  const { id } = await ctx.params;
  const spaces = await listSpaces();
  if (!spaces.some((s) => s.id === id)) return NextResponse.json({ error: "Space nicht gefunden." }, { status: 404 });

  const parsed = updateSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Der Space braucht einen Namen." }, { status: 400 });
  const problem = spaceNameError(parsed.data.name, spaces, id);
  if (problem) return NextResponse.json({ error: problem }, { status: 400 });

  const space = await renameSpace(id, parsed.data.name);
  console.log(JSON.stringify({ event: "dashboard_space_renamed", sub: auth.user.sub, id }));
  return NextResponse.json({ space });
}

/** DELETE /api/dashboard-spaces/{id} – removes the space; its dashboards move to the top level. */
export async function DELETE(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const auth = await editor();
  if (auth.error) return auth.error;
  const { id } = await ctx.params;
  if (!(await listSpaces()).some((s) => s.id === id)) return NextResponse.json({ error: "Space nicht gefunden." }, { status: 404 });

  // first take the dashboards out, then remove the space: nothing ever points to a missing space
  const inside = (await listDashboards()).filter((d) => d.space === id);
  for (const d of inside) await saveDashboard({ ...d, space: undefined });
  await deleteSpace(id);
  console.log(JSON.stringify({ event: "dashboard_space_deleted", sub: auth.user.sub, id, dashboards: inside.length }));
  return NextResponse.json({ ok: true });
}
