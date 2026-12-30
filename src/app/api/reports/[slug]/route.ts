import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getUser } from "@/lib/auth";
import { loadFolder } from "@/lib/report/folders";
import { canEditReportsIn, isAdmin } from "@/lib/roles";
import { TEAM_KEY_RE } from "@/lib/teams";
import { renderReportError } from "@/lib/report/editor/validate";
import {
  applyEdit,
  deleteReportDefinition,
  loadReportDefinition,
  saveReportDefinition,
} from "@/lib/report/editor/store";

export const runtime = "nodejs";

const updateSchema = z
  .object({
    title: z.string().min(1).max(160).optional().transform((s) => s?.trim()),
    description: z.string().max(400).nullable().optional().transform((s) => (s === null ? "" : s?.trim())),
    mdx: z.string().max(200_000).optional(),
    status: z.enum(["draft", "published"]).optional(),
    team: z.string().regex(TEAM_KEY_RE).optional(),
    /** Folder id inside the cube of the report; null = top level. */
    folder: z.string().max(40).nullable().optional(),
    private: z.boolean().optional(),
  })
  .refine((o) => Object.keys(o).length > 0, { message: "Leeres Update." });

/**
 * A report may only be (or stay) published when its MDX actually renders with the
 * allowlisted components. Broken drafts are fine – publishing is not.
 *
 * This is the full render check (server compile + allowlist AST pass); see
 * `renderReportError`. compileMDX alone would not catch an unknown component
 * like `<GarstigeKomponente/>` – that only fails at render time (500 on the
 * view), so the allowlist pass is mandatory.
 */
async function assertCompiles(mdx: string): Promise<string | null> {
  return renderReportError(mdx);
}

function loadDef(slug: string) {
  return loadReportDefinition(slug);
}

/** Updates a report (title/description/mdx/status/team). Only report_editors of the team (or admin). */
export async function PUT(req: NextRequest, ctx: { params: Promise<{ slug: string }> }) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });

  const { slug } = await ctx.params;
  const current = await loadDef(slug);
  if (!current) return NextResponse.json({ error: "Report nicht gefunden." }, { status: 404 });

  const parsed = updateSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Ungültige Eingabe: " + (parsed.error.issues[0]?.message ?? "") }, { status: 400 });
  }
  const patch = parsed.data;

  // Moving a report to another team requires editor rights in the *target* team too,
  // so a report_editor of team A cannot hand a report over to team B unseen.
  const targetTeam = patch.team ?? current.team;
  if ((!isAdmin(user.role) && !(user.teams as readonly string[]).includes(targetTeam)) || !canEditReportsIn(user, targetTeam)) {
    return NextResponse.json({ error: "Keine Berechtigung für diesen Report." }, { status: 403 });
  }

  // Publishing (or changing the MDX of an already published report) requires a valid
  // render. We check the *effective* MDX after merging the patch, so flipping a draft
  // to published is guarded even when the source did not change in this request.
  const mdxChanged = patch.mdx !== undefined && patch.mdx !== current.mdx;
  const newlyPublishing = patch.status === "published" && current.status !== "published";
  if (newlyPublishing || (current.status === "published" && mdxChanged)) {
    const err = await assertCompiles(patch.mdx ?? current.mdx);
    if (err) {
      return NextResponse.json(
        { error: `Report ließe sich nicht rendern und wurde deshalb nicht gespeichert: ${err}` },
        { status: 422 },
      );
    }
  }

  // Only the owner sees a private report, so only the owner may make it private
  if (patch.private !== undefined && current.ownerSub !== user.sub && user.role !== "admin") {
    return NextResponse.json({ error: "Nur die Person, die den Report angelegt hat, kann ihn privat stellen." }, { status: 403 });
  }
  if (current.private && current.ownerSub !== user.sub) {
    return NextResponse.json({ error: "Report nicht gefunden." }, { status: 404 });
  }
  if (typeof patch.folder === "string" && !(await loadFolder(patch.folder))) {
    return NextResponse.json({ error: "Diesen Ordner gibt es nicht mehr." }, { status: 400 });
  }

  const updated = applyEdit(current, { ...patch, userSub: user.sub, userName: user.name });
  await saveReportDefinition(updated);
  return NextResponse.json({ report: updated });
}

/** Deletes a report. Only report_editors of the team (or admin). */
export async function DELETE(_req: NextRequest, ctx: { params: Promise<{ slug: string }> }) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });

  const { slug } = await ctx.params;
  const current = await loadDef(slug);
  if (!current) return NextResponse.json({ error: "Report nicht gefunden." }, { status: 404 });
  if (!canEditReportsIn(user, current.team)) {
    return NextResponse.json({ error: "Keine Berechtigung für diesen Report." }, { status: 403 });
  }

  await deleteReportDefinition(slug);
  return NextResponse.json({ ok: true });
}
