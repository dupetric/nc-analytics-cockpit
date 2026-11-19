import { NextResponse, type NextRequest } from "next/server";
import { getUser } from "@/lib/auth";
import { isAdmin } from "@/lib/roles";
import { revokeToken } from "@/lib/api/tokens";

export async function DELETE(req: NextRequest) {
  const user = await getUser();
  if (!user || !isAdmin(user.role)) return NextResponse.json({ error: "Kein Zugriff" }, { status: 403 });
  const id = Number(req.nextUrl.pathname.split("/").pop());
  try {
    await revokeToken(id);
    return new NextResponse(null, { status: 204 });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Ungültige Anfrage" }, { status: 400 });
  }
}
