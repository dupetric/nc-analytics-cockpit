import { redirect } from "next/navigation";
import { ThemeToggle } from "@/components/ThemeToggle";
import { NewReportButton } from "@/components/report/NewReportButton";
import { ReportCard } from "@/components/report/ReportCard";
import { getUser } from "@/lib/auth";
import { canEditReportsIn } from "@/lib/roles";
import { listReportsFor } from "@/lib/report/reader";

export const dynamic = "force-dynamic";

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
              <ReportCard key={`d-${report.slug}`} report={report} />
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
                <ReportCard key={`p-${report.slug}`} report={report} />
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
