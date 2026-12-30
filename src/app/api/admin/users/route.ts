import { NextResponse, type NextRequest } from "next/server";
import { recordAudit } from "@/lib/audit";
import { getUser } from "@/lib/auth";
import { isAdmin } from "@/lib/roles";
import { createUser, listUsers } from "@/lib/admin";

export async function GET() {
  const user = await getUser();
  if (!user || !isAdmin(user.role)) {
    return NextResponse.json({ error: "Kein Zugriff" }, { status: 403 });
  }
  return NextResponse.json(await listUsers());
}

export async function POST(req: NextRequest) {
  const user = await getUser();
  if (!user || !isAdmin(user.role)) {
    return NextResponse.json({ error: "Kein Zugriff" }, { status: 403 });
  }
  try {
    const body = await req.json();
    const created = await createUser(body);
    await recordAudit({
      actorSub: user.sub,
      actorName: user.name,
      action: "admin.user.create",
      targetType: "user",
      targetId: created.id,
      outcome: "ok",
      meta: {
        username: created.username,
        role: created.role,
        teams: created.memberships.map((m) => m.team),
      },
    });
    return NextResponse.json(created, { status: 201 });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Ungültige Anfrage" }, { status: 400 });
  }
}
