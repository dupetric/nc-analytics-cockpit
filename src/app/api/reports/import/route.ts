import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getUser } from "@/lib/auth";
import { canEditReportsIn, isAdmin } from "@/lib/roles";
import { TEAM_KEY_RE } from "@/lib/teams";
import { newDraft, saveReportDefinition, uniqueSlug } from "@/lib/report/editor/store";

export const runtime = "nodejs";

const itemSchema = z
  .object({
    title: z.string().max(160).optional().transform((s) => s?.trim() ?? ""),
    description: z.string().max(400).optional().transform((s) => s?.trim()),
    team: z.string().regex(TEAM_KEY_RE).optional(),
    mdx: z.string(),
  })
  .passthrough();

const bodySchema = z.object({ reports: z.array(itemSchema).min(1).max(50) });

/**
 * POST /api/reports/import – creates a new DRAFT report per imported
 * definition (the shape written by GET /api/reports/export-all, or one
 * definition per file). The slug is always fresh, so an import never
 * overwrites an existing report; the imported MDX goes through the same
 * guards as any report body.
 */
export async function POST(req: NextRequest) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });

  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Ungültige Import-Datei: " + parsed.error.issues[0]?.message }, { status: 400 });
  }

  const defaultTeam = user.teams.find((t) => canEditReportsIn(user, t)) ?? (isAdmin(user.role) ? "basic" : undefined);
  if (!defaultTeam) {
    return NextResponse.json({ error: "Kein Team, für das du Reports erstellen darfst." }, { status: 403 });
  }

  const slugs: string[] = [];
  for (const item of parsed.data.reports) {
    const title = item.title || "Importierter Report";
    const team =
      item.team && (isAdmin(user.role) || (user.teams as readonly string[]).includes(item.team)) && canEditReportsIn(user, item.team)
        ? item.team
        : defaultTeam;
    const slug = await uniqueSlug(title);
    const def = newDraft({
      slug,
      title,
      description: item.description,
      team,
      userSub: user.sub,
      userName: user.name,
      mdx: item.mdx,
    });
    await saveReportDefinition(def);
    slugs.push(slug);
  }

  console.log(JSON.stringify({ event: "reports_imported", sub: user.sub, count: slugs.length }));
  return NextResponse.json({ created: slugs.length, slugs }, { status: 201 });
}
