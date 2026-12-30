import { NextResponse, type NextRequest } from "next/server";
import { recordAudit } from "@/lib/audit";
import { getUser } from "@/lib/auth";
import { isAdmin } from "@/lib/roles";
import { updateTeam, deleteTeam } from "@/lib/admin";

async function requireAdmin() {
  const user = await getUser();
  return user && isAdmin(user.role) ? user : null;
}

function idOf(req: NextRequest): number {
  return Number(req.nextUrl.pathname.split("/").pop());
}

export async function PATCH(req: NextRequest) {
  const admin = await requireAdmin();
  if (!admin) return NextResponse.json({ error: "Kein Zugriff" }, { status: 403 });
  try {
    const body = await req.json();
    const team = await updateTeam(idOf(req), body);
    await recordAudit({
      actorSub: admin.sub,
      actorName: admin.name,
      action: "admin.team.update",
      targetType: "team",
      targetId: team.key,
      outcome: "ok",
      meta: { id: team.id, name: team.name, parentKey: team.parentKey },
    });
    return NextResponse.json(team);
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Ungültige Anfrage" }, { status: 400 });
  }
}

export async function DELETE(req: NextRequest) {
  const admin = await requireAdmin();
  if (!admin) return NextResponse.json({ error: "Kein Zugriff" }, { status: 403 });
  try {
    const id = idOf(req);
    await deleteTeam(id);
    await recordAudit({
      actorSub: admin.sub,
      actorName: admin.name,
      action: "admin.team.delete",
      targetType: "team",
      targetId: id,
      outcome: "ok",
    });
    return new NextResponse(null, { status: 204 });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Ungültige Anfrage" }, { status: 400 });
  }
}
