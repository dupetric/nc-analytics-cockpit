import { NextResponse, type NextRequest } from "next/server";
import { recordAudit } from "@/lib/audit";
import { getUser } from "@/lib/auth";
import { isAdmin } from "@/lib/roles";
import { maskDataSource, mergeMaskedSourceConfig } from "@/lib/source-secrets";
import type { SourceKind } from "@/lib/source-types";
import { deleteSource, listSources, updateSource } from "@/lib/sources";

export const dynamic = "force-dynamic";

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
    const id = idOf(req);
    const body = await req.json();
    let config = body.config;
    if (config !== undefined) {
      const existing = (await listSources()).find((s) => s.id === id);
      config = mergeMaskedSourceConfig(config, existing?.config);
    }
    const source = await updateSource(id, {
      name: body.name !== undefined ? String(body.name) : undefined,
      kind: body.kind !== undefined ? (String(body.kind) as SourceKind) : undefined,
      config,
      enabled: body.enabled,
    });
    await recordAudit({
      actorSub: admin.sub,
      actorName: admin.name,
      action: "admin.source.update",
      targetType: "source",
      targetId: source.key,
      outcome: "ok",
      meta: { id: source.id, kind: source.kind, enabled: source.enabled, configUpdated: body.config !== undefined },
    });
    return NextResponse.json(maskDataSource(source));
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Ungültige Anfrage" }, { status: 400 });
  }
}

export async function DELETE(req: NextRequest) {
  const admin = await requireAdmin();
  if (!admin) return NextResponse.json({ error: "Kein Zugriff" }, { status: 403 });
  try {
    const id = idOf(req);
    await deleteSource(id);
    await recordAudit({
      actorSub: admin.sub,
      actorName: admin.name,
      action: "admin.source.delete",
      targetType: "source",
      targetId: id,
      outcome: "ok",
    });
    return new NextResponse(null, { status: 204 });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Ungültige Anfrage" }, { status: 400 });
  }
}
