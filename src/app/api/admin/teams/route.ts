import { NextResponse, type NextRequest } from "next/server";
import { recordAudit } from "@/lib/audit";
import { getUser } from "@/lib/auth";
import { isAdmin } from "@/lib/roles";
import { createTeam, listTeams } from "@/lib/admin";

export async function GET() {
  const user = await getUser();
  if (!user || !isAdmin(user.role)) return NextResponse.json({ error: "Kein Zugriff" }, { status: 403 });
  return NextResponse.json(await listTeams());
}

export async function POST(req: NextRequest) {
  const user = await getUser();
  if (!user || !isAdmin(user.role)) return NextResponse.json({ error: "Kein Zugriff" }, { status: 403 });
  try {
    const body = await req.json();
    const team = await createTeam(body);
    await recordAudit({
      actorSub: user.sub,
      actorName: user.name,
      action: "admin.team.create",
      targetType: "team",
      targetId: team.key,
      outcome: "ok",
      meta: { id: team.id, name: team.name, parentKey: team.parentKey },
    });
    return NextResponse.json(team, { status: 201 });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Ungültige Anfrage" }, { status: 400 });
  }
}
