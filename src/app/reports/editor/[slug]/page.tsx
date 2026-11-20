import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { ThemeToggle } from "@/components/ThemeToggle";
import { ReportEditor } from "@/components/report/ReportEditor";
import { getUser } from "@/lib/auth";
import { canEditReportsIn } from "@/lib/roles";
import { loadEditorReport } from "@/lib/report/reader";
import { TEAM_LABEL } from "@/lib/teams";

export const dynamic = "force-dynamic";

export default async function EditorPage({ params }: { params: Promise<{ slug: string }> }) {
  const user = await getUser();
  if (!user) redirect("/api/auth/login");

  const { slug } = await params;
  const def = await loadEditorReport(user, slug);
  if (!def) notFound();

  const editableTeams = user.teams.filter((t) => canEditReportsIn(user, t));

  return (
    <>
      <header className="top reports-head">
        <h1>
          Editor
          <small>{TEAM_LABEL[def.team]}</small>
        </h1>
        <div className="filters">
          <Link className="btn small" href={`/reports/editor/${slug}/visual`}>
            Visuell
          </Link>
          <Link className="btn small" href="/reports">
            Zurück zu Reports
          </Link>
          <ThemeToggle />
        </div>
      </header>

      <ReportEditor def={def} editableTeams={editableTeams} />
    </>
  );
}
