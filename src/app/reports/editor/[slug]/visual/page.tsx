import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { ThemeToggle } from "@/components/ThemeToggle";
import { VisualReportEditor } from "@/components/report/VisualReportEditor";
import { getUser } from "@/lib/auth";
import { canEditReportsIn } from "@/lib/roles";
import { loadEditorReport } from "@/lib/report/reader";
import { starterMdx } from "@/lib/report/editor/blocks";
import { visualConfigFromMdx } from "@/lib/report/editor/builder/mdx";
import { TEAM_LABEL } from "@/lib/teams";

export const dynamic = "force-dynamic";

/**
 * WG2 – Visual report editor route (`/reports/editor/[slug]/visual`).
 *
 * The second editor mode next to the MDX-source editor: a declarative cube-chart
 * builder (Superset/eazyBI-like, minimal v1). The page decides between THREE
 * cases so a brand-new report can also be STARTED in the visual mode:
 *
 * 1. Restored visual report – the stored body is a single buildable
 *    `<QueryCube … />` artifact (`visualConfigFromMdx` non-null): mount the
 *    editor with its controls restored from that artifact.
 * 2. Fresh/empty report – the body is empty or still the untouched starter
 *    body (`starterMdx()`): mount the editor in the empty-start state
 *    (`fresh`) so the user can build the first chart. Nothing is persisted
 *    until a valid config exists.
 * 3. Any other hand-authored content (multi-block MDX, foreign widgets, a
 *    QueryCube that is not `v1`-rebuildable) – keep the German notice + back
 *    link, protecting hand-written reports from being silently overwritten.
 */
export default async function VisualEditorPage({ params }: { params: Promise<{ slug: string }> }) {
  const user = await getUser();
  if (!user) redirect("/api/auth/login");

  const { slug } = await params;
  const def = await loadEditorReport(user, slug);
  if (!def) notFound();

  const editableTeams = user.teams.filter((t) => canEditReportsIn(user, t));
  const restored = visualConfigFromMdx(def.mdx);
  const fresh =
    def.mdx.trim().length === 0 ||
    def.mdx.trim() === starterMdx().trim();

  return (
    <>
      <header className="top reports-head">
        <h1>
          Editor
          <small>{TEAM_LABEL[def.team]}</small>
        </h1>
        <div className="filters">
          <span className="visual-editor-mode" title="Dies ist der visuelle Editor">
            Visuell
          </span>
          <Link className="btn small" href={`/reports/editor/${slug}`}>
            MDX-Quelltext
          </Link>
          <Link className="btn small" href="/reports">
            Zurück zu Reports
          </Link>
          <ThemeToggle />
        </div>
      </header>

      {restored ? (
        <VisualReportEditor def={def} editableTeams={editableTeams} />
      ) : fresh ? (
        <VisualReportEditor def={def} editableTeams={editableTeams} fresh />
      ) : (
        <div className="card visual-editor-notice">
          <h3>Dieser Report ist kein visuell erstellter Report.</h3>
          <p className="empty">
            Dieser Report wurde über den MDX-Quelltext-Editor erstellt und kann im visuellen Editor nicht bearbeitet
            werden. Wechsle in den MDX-Quelltext-Editor, um ihn zu ändern.
          </p>
          <Link className="btn small primary" href={`/reports/editor/${slug}`}>
            Zum MDX-Quelltext-Editor
          </Link>
        </div>
      )}
    </>
  );
}
