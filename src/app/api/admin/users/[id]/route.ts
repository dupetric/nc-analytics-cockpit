import { NextResponse, type NextRequest } from "next/server";
import { recordAudit } from "@/lib/audit";
import { getUser } from "@/lib/auth";
import { isAdmin } from "@/lib/roles";
import { updateUser, deleteUser } from "@/lib/admin";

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
    const updated = await updateUser(idOf(req), body);
    await recordAudit({
      actorSub: admin.sub,
      actorName: admin.name,
      action: "admin.user.update",
      targetType: "user",
      targetId: updated.id,
      outcome: "ok",
      meta: {
        role: updated.role,
        isActive: updated.is_active,
        changedFields: body && typeof body === "object" ? Object.keys(body as Record<string, unknown>) : [],
      },
    });
    return NextResponse.json(updated);
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Ungültige Anfrage" }, { status: 400 });
  }
}

export async function DELETE(req: NextRequest) {
  const admin = await requireAdmin();
  if (!admin) return NextResponse.json({ error: "Kein Zugriff" }, { status: 403 });
  try {
    const id = idOf(req);
    await deleteUser(id);
    await recordAudit({
      actorSub: admin.sub,
      actorName: admin.name,
      action: "admin.user.delete",
      targetType: "user",
      targetId: id,
      outcome: "ok",
    });
    return new NextResponse(null, { status: 204 });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Ungültige Anfrage" }, { status: 400 });
  }
}
