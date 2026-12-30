import { NextResponse, type NextRequest } from "next/server";
import { recordAudit } from "@/lib/audit";
import { getUser } from "@/lib/auth";
import { isAdmin } from "@/lib/roles";
import { loadDesign, saveDesign } from "@/lib/design";
import { DESIGNS, isDesign } from "@/lib/design-tokens";

export const dynamic = "force-dynamic";

async function requireAdmin() {
  const user = await getUser();
  return user && isAdmin(user.role) ? user : null;
}

/** The active corporate design and the ones to choose from. */
export async function GET() {
  if (!(await requireAdmin())) return NextResponse.json({ error: "Kein Zugriff" }, { status: 403 });
  return NextResponse.json({ design: await loadDesign(), designs: DESIGNS });
}

export async function PUT(req: NextRequest) {
  const admin = await requireAdmin();
  if (!admin) return NextResponse.json({ error: "Kein Zugriff" }, { status: 403 });
  const body = (await req.json().catch(() => null)) as { design?: unknown } | null;
  if (!isDesign(body?.design)) return NextResponse.json({ error: "Unbekanntes Design" }, { status: 400 });
  await saveDesign(body.design);
  await recordAudit({
    actorSub: admin.sub,
    actorName: admin.name,
    action: "admin.settings.design.update",
    targetType: "settings",
    targetId: "design",
    outcome: "ok",
    meta: { design: body.design },
  });
  return NextResponse.json({ design: body.design, designs: DESIGNS });
}
