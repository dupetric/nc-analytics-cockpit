import { NextResponse, type NextRequest } from "next/server";
import { getUser } from "@/lib/auth";
import { isAdmin } from "@/lib/roles";
import type { SourceKind } from "@/lib/source-types";
import { updateSource, deleteSource } from "@/lib/sources";

export const dynamic = "force-dynamic";

async function forbidden(): Promise<boolean> {
  const user = await getUser();
  return !user || !isAdmin(user.role);
}

function idOf(req: NextRequest): number {
  return Number(req.nextUrl.pathname.split("/").pop());
}

export async function PATCH(req: NextRequest) {
  if (await forbidden()) return NextResponse.json({ error: "Kein Zugriff" }, { status: 403 });
  try {
    const body = await req.json();
    const source = await updateSource(idOf(req), {
      name: body.name !== undefined ? String(body.name) : undefined,
      kind: body.kind !== undefined ? (String(body.kind) as SourceKind) : undefined,
      config: body.config,
      enabled: body.enabled,
    });
    return NextResponse.json(source);
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Ungültige Anfrage" }, { status: 400 });
  }
}

export async function DELETE(req: NextRequest) {
  if (await forbidden()) return NextResponse.json({ error: "Kein Zugriff" }, { status: 403 });
  try {
    await deleteSource(idOf(req));
    return new NextResponse(null, { status: 204 });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Ungültige Anfrage" }, { status: 400 });
  }
}
