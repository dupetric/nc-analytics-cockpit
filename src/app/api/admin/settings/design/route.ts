import { NextResponse, type NextRequest } from "next/server";
import { getUser } from "@/lib/auth";
import { isAdmin } from "@/lib/roles";
import { loadDesign, saveDesign } from "@/lib/design";
import { DESIGNS, isDesign } from "@/lib/design-tokens";

export const dynamic = "force-dynamic";

async function forbidden(): Promise<boolean> {
  const user = await getUser();
  return !user || !isAdmin(user.role);
}

/** The active corporate design and the ones to choose from. */
export async function GET() {
  if (await forbidden()) return NextResponse.json({ error: "Kein Zugriff" }, { status: 403 });
  return NextResponse.json({ design: await loadDesign(), designs: DESIGNS });
}

export async function PUT(req: NextRequest) {
  if (await forbidden()) return NextResponse.json({ error: "Kein Zugriff" }, { status: 403 });
  const body = (await req.json().catch(() => null)) as { design?: unknown } | null;
  if (!isDesign(body?.design)) return NextResponse.json({ error: "Unbekanntes Design" }, { status: 400 });
  await saveDesign(body.design);
  return NextResponse.json({ design: body.design, designs: DESIGNS });
}
