import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getUser } from "@/lib/auth";
import { canEditReportsIn, isAdmin } from "@/lib/roles";
import { TEAM_KEY_RE, type TeamKey } from "@/lib/teams";
import { newDraft, saveReportDefinition, uniqueSlug } from "@/lib/report/editor/store";

export const runtime = "nodejs";

const createSchema = z.object({
  title: z.string().max(160).optional().transform((s) => s?.trim() || ""),
  description: z.string().max(400).optional().transform((s) => s?.trim()),
  team: z.string().regex(TEAM_KEY_RE).optional(),
});

/**
 * Creates a new draft report and returns the slug the editor should open.
 * The details (Titel/Beschreibung/Team) are edited in the editor afterwards, so
 * an empty draft is fine here: title defaults to "New report" and team to the
 * first team the user may edit in. The body starts EMPTY: builder and source
 * are two views of the same report, so there must be no starter text that only
 * one of them shows.
 */
export async function POST(req: NextRequest) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });

  const parsed = createSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Ungültige Eingabe: " + parsed.error.issues[0]?.message }, { status: 400 });
  }
  const { title, description, team } = parsed.data;

  const teamKey: TeamKey | undefined =
    team ?? user.teams.find((t) => canEditReportsIn(user, t)) ?? (isAdmin(user.role) ? "basic" : undefined);
  if (!teamKey) {
    return NextResponse.json({ error: "Kein Team, für das du Reports erstellen darfst." }, { status: 403 });
  }
  if (!(isAdmin(user.role) || (user.teams as readonly string[]).includes(teamKey)) || !canEditReportsIn(user, teamKey)) {
    return NextResponse.json({ error: "Keine Berechtigung, Reports zu erstellen." }, { status: 403 });
  }

  const slug = await uniqueSlug(title || "New report");
  const def = newDraft({
    slug,
    title: title || "New report",
    description,
    team: teamKey,
    userSub: user.sub,
    userName: user.name,
    mdx: "",
  });
  await saveReportDefinition(def);

  return NextResponse.json({ slug, report: def }, { status: 201 });
}
