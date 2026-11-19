import { NextResponse, type NextRequest } from "next/server";
import { getUser } from "@/lib/auth";
import { isAdmin } from "@/lib/roles";
import { setUserPassword } from "@/lib/admin";

export async function POST(req: NextRequest) {
  const user = await getUser();
  if (!user || !isAdmin(user.role)) {
    return NextResponse.json({ error: "Kein Zugriff" }, { status: 403 });
  }
  // Route: /api/admin/users/[id]/password – the id is the second-last segment
  const parts = req.nextUrl.pathname.split("/");
  const id = Number(parts[parts.length - 2]);
  try {
    const { password } = await req.json();
    await setUserPassword(id, password);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Ungültige Anfrage" }, { status: 400 });
  }
}
