import { redirect } from "next/navigation";
import { ThemeToggle } from "@/components/ThemeToggle";
import { NewReportButton } from "@/components/report/NewReportButton";
import { getUser } from "@/lib/auth";
import { canEditReportsIn } from "@/lib/roles";
import { TEAM_LABEL } from "@/lib/teams";
import { listReportsFor, type ReportCard } from "@/lib/report/reader";

export const dynamic = "force-dynamic";

function EditableMark({ editable }: { editable: boolean }) {
  if (!editable) return null;
  return (
    <span className="report-edit-badge" title="Diesen Report im Editor öffnen">
      ✎
    </span>
  );
}

function ReportCardView({ report }: { report: ReportCard }) {
  const href = report.status === "draft" ? `/reports/editor/${report.slug}` : `/reports/${report.slug}`;
  const badge = report.status === "draft" ? <span className="badge draft">Entwurf</span> : null;
  const owner = report.ownerName ? <span className="owner">· {report.ownerName}</span> : null;
  return (
    <a className="report-card" href={href}>
      <span className="team">
        {!report.editable ? null : <EditableMark editable />}
        {TEAM_LABEL[report.team]}
        {badge}
      </span>
      <h3>{report.title}</h3>
      {report.description && <p>{report.description}</p>}
      <span className="meta">
        {report.source === "editor" ? "Editor-Report" : "VCS-Report"}
        {owner}
      </span>
    </a>
  );
}

export default async function ReportsPage() {
  const user = await getUser();
  if (!user) redirect("/api/auth/login");

  const [reports] = await Promise.all([listReportsFor(user)]);
  const editableTeams = user.teams.filter((t) => canEditReportsIn(user, t));
  const canCreate = editableTeams.length > 0;
  const defaultTeam = editableTeams[0];
  const drafts = reports.filter((r) => r.status === "draft");
  const published = reports.filter((r) => r.status !== "draft");

  return (
    <>
      <header className="top reports-head">
        <h1>
          Reports
          <small>Veröffentlichte und eigene Reports aus dem Editor, plus gepflegte MDX-Reports</small>
        </h1>
        <div className="filters">
          {canCreate && defaultTeam && <NewReportButton defaultTeam={defaultTeam} />}
          <ThemeToggle />
        </div>
      </header>

      {drafts.length > 0 && (
        <section className="report-section">
          <h2>Entwürfe</h2>
          <div className="report-grid">
            {drafts.map((report) => (
              <ReportCardView key={`d-${report.slug}`} report={report} />
            ))}
          </div>
        </section>
      )}

      <section className="report-section">
        {published.length > 0 ? (
          <>
            {drafts.length > 0 && <h2>Veröffentlicht</h2>}
            <div className="report-grid">
              {published.map((report) => (
                <ReportCardView key={`p-${report.slug}`} report={report} />
              ))}
            </div>
          </>
        ) : (
          <div className="card">
            <h3>{drafts.length > 0 ? "Noch keine veröffentlichten Reports" : "Noch keine Reports"}</h3>
            <p className="empty">
              {canCreate
                ? "Lege über „+ Neuer Report“ deinen ersten Bericht an – mit Bausteinen, Live-Vorschau und Veröffentlichen für dein Team."
                : "Berichte erscheinen hier, sobald sie für dein Team veröffentlicht wurden."}
            </p>
          </div>
        )}
      </section>
    </>
  );
}
