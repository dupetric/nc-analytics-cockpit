import { NextResponse, type NextRequest } from "next/server";
import { recordAudit } from "@/lib/audit";
import { getUser } from "@/lib/auth";
import { isAdmin } from "@/lib/roles";
import { maskDataSource, mergeMaskedSourceConfig } from "@/lib/source-secrets";
import { createSource, listSources } from "@/lib/sources";

export const dynamic = "force-dynamic";

async function requireAdmin() {
  const user = await getUser();
  return user && isAdmin(user.role) ? user : null;
}

export async function GET() {
  if (!(await requireAdmin())) return NextResponse.json({ error: "Kein Zugriff" }, { status: 403 });
  // ohne Datenbank: Datei-Store (listSources routet intern, A4)
  return NextResponse.json((await listSources()).map(maskDataSource));
}

export async function POST(req: NextRequest) {
  const admin = await requireAdmin();
  if (!admin) return NextResponse.json({ error: "Kein Zugriff" }, { status: 403 });
  try {
    const body = await req.json();
    const source = await createSource({
      key: String(body.key ?? ""),
      name: String(body.name ?? ""),
      kind: String(body.kind ?? "custom") as Parameters<typeof createSource>[0]["kind"],
      config: body.config !== undefined ? mergeMaskedSourceConfig(body.config, undefined) : undefined,
      enabled: body.enabled,
    });
    await recordAudit({
      actorSub: admin.sub,
      actorName: admin.name,
      action: "admin.source.create",
      targetType: "source",
      targetId: source.key,
      outcome: "ok",
      meta: { id: source.id, kind: source.kind, enabled: source.enabled },
    });
    return NextResponse.json(maskDataSource(source), { status: 201 });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Ungültige Anfrage" }, { status: 400 });
  }
}
