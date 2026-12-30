import { NextResponse, type NextRequest } from "next/server";
import { recordAudit } from "@/lib/audit";
import { getUser } from "@/lib/auth";
import { isAdmin } from "@/lib/roles";
import { loadBrand, saveBrand, validateBrand } from "@/lib/brand";

export const dynamic = "force-dynamic";

async function requireAdmin() {
  const user = await getUser();
  return user && isAdmin(user.role) ? user : null;
}

export async function GET() {
  if (!(await requireAdmin())) return NextResponse.json({ error: "Kein Zugriff" }, { status: 403 });
  return NextResponse.json(await loadBrand());
}

export async function PUT(req: NextRequest) {
  const admin = await requireAdmin();
  if (!admin) return NextResponse.json({ error: "Kein Zugriff" }, { status: 403 });
  try {
    const brand = validateBrand(await req.json().catch(() => null));
    await saveBrand(brand);
    await recordAudit({
      actorSub: admin.sub,
      actorName: admin.name,
      action: "admin.settings.brand.update",
      targetType: "settings",
      targetId: "brand",
      outcome: "ok",
      meta: { name: brand.name, logo: brand.logo },
    });
    return NextResponse.json(await loadBrand());
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Ungültige Anfrage" }, { status: 400 });
  }
}
