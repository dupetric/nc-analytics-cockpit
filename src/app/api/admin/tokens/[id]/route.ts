import { NextResponse, type NextRequest } from "next/server";
import { recordAudit } from "@/lib/audit";
import { getUser } from "@/lib/auth";
import { isAdmin } from "@/lib/roles";
import { revokeToken } from "@/lib/api/tokens";

export async function DELETE(req: NextRequest) {
  const user = await getUser();
  if (!user || !isAdmin(user.role)) return NextResponse.json({ error: "Kein Zugriff" }, { status: 403 });
  const id = Number(req.nextUrl.pathname.split("/").pop());
  try {
    await revokeToken(id);
    await recordAudit({
      actorSub: user.sub,
      actorName: user.name,
      action: "admin.token.revoke",
      targetType: "token",
      targetId: id,
      outcome: "ok",
    });
    return new NextResponse(null, { status: 204 });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Ungültige Anfrage" }, { status: 400 });
  }
}
