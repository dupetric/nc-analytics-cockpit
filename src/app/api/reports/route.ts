import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getUser } from "@/lib/auth";
import { canEditReportsIn } from "@/lib/roles";
import { type Team } from "@/lib/teams";
import { starterMdx } from "@/lib/report/editor/blocks";
import { newDraft, saveReportDefinition, uniqueSlug } from "@/lib/report/editor/store";

export const runtime = "nodejs";

const createSchema = z.object({
  title: z.string().min(1).max(160).transform((s) => s.trim()),
  description: z.string().max(400).optional().transform((s) => s?.trim()),
  team: z.enum(["basic", "technical"]),
});

/** Creates a new draft report. Returns the slug the editor should open. */
export async function POST(req: NextRequest) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });

  const parsed = createSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Ungültige Eingabe: " + parsed.error.issues[0]?.message }, { status: 400 });
  }
  const { title, description, team } = parsed.data;

  const teamKey: Team = team;
  if (!user.teams.includes(teamKey)) {
    return NextResponse.json({ error: "Kein Zugriff auf dieses Team." }, { status: 403 });
  }
  if (!canEditReportsIn(user, teamKey)) {
    return NextResponse.json({ error: "Keine Berechtigung, Reports zu erstellen." }, { status: 403 });
  }

  const slug = await uniqueSlug(title);
  const def = newDraft({
    slug,
    title,
    description,
    team: teamKey,
    userSub: user.sub,
    userName: user.name,
    mdx: starterMdx(),
  });
  await saveReportDefinition(def);

  return NextResponse.json({ slug, report: def }, { status: 201 });
}
