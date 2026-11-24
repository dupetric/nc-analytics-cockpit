import { NextResponse, type NextRequest } from "next/server";
import { getUser } from "@/lib/auth";
import { isDatabaseConfigured } from "@/lib/db/pool";
import { isAdmin } from "@/lib/roles";
import { createSource, listSources } from "@/lib/sources";

export const dynamic = "force-dynamic";

async function forbidden(): Promise<boolean> {
  const user = await getUser();
  return !user || !isAdmin(user.role);
}

export async function GET() {
  if (await forbidden()) return NextResponse.json({ error: "Kein Zugriff" }, { status: 403 });
  // without a database there are no stored sources yet; the page says so itself
  if (!isDatabaseConfigured()) return NextResponse.json([]);
  return NextResponse.json(await listSources());
}

export async function POST(req: NextRequest) {
  if (await forbidden()) return NextResponse.json({ error: "Kein Zugriff" }, { status: 403 });
  try {
    const body = await req.json();
    const source = await createSource({
      key: String(body.key ?? ""),
      name: String(body.name ?? ""),
      kind: String(body.kind ?? "custom") as Parameters<typeof createSource>[0]["kind"],
      config: body.config,
      enabled: body.enabled,
    });
    return NextResponse.json(source, { status: 201 });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Ungültige Anfrage" }, { status: 400 });
  }
}
