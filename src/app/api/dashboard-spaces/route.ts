import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getUser } from "@/lib/auth";
import { spaceNameError } from "@/lib/dashboard/browse";
import { createSpace, listSpaces } from "@/lib/dashboard/spaces";
import { canEditReportsInAny, ROLES } from "@/lib/roles";

export const runtime = "nodejs";

const bodySchema = z.object({
  name: z.string(),
  roles: z.array(z.enum(ROLES)).max(ROLES.length).optional(),
});

/** POST /api/dashboard-spaces – creates a space (a folder for dashboards). For everyone who may build reports. */
export async function POST(req: NextRequest) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });
  if (!canEditReportsInAny(user, user.teams)) return NextResponse.json({ error: "Keine Berechtigung, Spaces anzulegen." }, { status: 403 });

  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Der Space braucht einen Namen." }, { status: 400 });
  const problem = spaceNameError(parsed.data.name, await listSpaces());
  if (problem) return NextResponse.json({ error: problem }, { status: 400 });

  const space = await createSpace(parsed.data.name, parsed.data.roles ?? []);
  console.log(JSON.stringify({ event: "dashboard_space_created", sub: user.sub, id: space.id, roles: space.roles }));
  return NextResponse.json({ space }, { status: 201 });
}
