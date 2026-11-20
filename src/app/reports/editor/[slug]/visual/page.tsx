import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { ThemeToggle } from "@/components/ThemeToggle";
import { VisualReportEditor } from "@/components/report/VisualReportEditor";
import { getUser } from "@/lib/auth";
import { canEditReportsIn } from "@/lib/roles";
import { loadEditorReport } from "@/lib/report/reader";
import { visualConfigFromMdx } from "@/lib/report/editor/builder/mdx";
import { TEAM_LABEL } from "@/lib/teams";

export const dynamic = "force-dynamic";

/**
 * WG2 – Visual report editor route (`/reports/editor/[slug]/visual`).
 *
 * The second editor mode next to the MDX-source editor: a declarative cube-chart
 * builder (Superset/eazyBI-like, minimal v1). When the stored report body is a
 * single buildable `<QueryCube … />` artifact (`visualConfigFromMdx` non-null)
 * the visual editor mounts with its controls restored from that artifact;
 * otherwise a German notice points back to the MDX editor – no silent semantic
 * change, no redirect.
 */
export default async function VisualEditorPage({ params }: { params: Promise<{ slug: string }> }) {
  const user = await getUser();
  if (!user) redirect("/api/auth/login");

  const { slug } = await params;
  const def = await loadEditorReport(user, slug);
  if (!def) notFound();

  const editableTeams = user.teams.filter((t) => canEditReportsIn(user, t));
  const isVisual = visualConfigFromMdx(def.mdx) !== null;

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

      {isVisual ? (
        <VisualReportEditor def={def} editableTeams={editableTeams} />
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
