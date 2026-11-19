import { NextResponse, type NextRequest } from "next/server";
import { getUser } from "@/lib/auth";
import { isAdmin } from "@/lib/roles";
import { createToken, listTokens } from "@/lib/api/tokens";

export async function GET() {
  const user = await getUser();
  if (!user || !isAdmin(user.role)) return NextResponse.json({ error: "Kein Zugriff" }, { status: 403 });
  return NextResponse.json(await listTokens());
}

export async function POST(req: NextRequest) {
  const user = await getUser();
  if (!user || !isAdmin(user.role)) return NextResponse.json({ error: "Kein Zugriff" }, { status: 403 });
  try {
    const body = await req.json();
    const result = await createToken({
      userId: Number(body.userId),
      name: String(body.name ?? ""),
      scopes: Array.isArray(body.scopes) ? (body.scopes as string[]) : [],
      expiresInDays: body.expiresInDays !== null && body.expiresInDays !== undefined ? Number(body.expiresInDays) : null,
    });
    return NextResponse.json(result, { status: 201 });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Ungültige Anfrage" }, { status: 400 });
  }
}
