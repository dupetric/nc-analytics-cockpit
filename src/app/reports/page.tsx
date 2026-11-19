import { redirect } from "next/navigation";
import { ThemeToggle } from "@/components/ThemeToggle";
import { getUser } from "@/lib/auth";
import { listReports, type ReportMeta } from "@/lib/report/mdx/load";
import { TEAM_LABEL } from "@/lib/teams";

export const dynamic = "force-dynamic";

function ReportCard({ report }: { report: ReportMeta }) {
  return (
    <a className="report-card" href={`/reports/${report.slug}`}>
      <span className="team">{TEAM_LABEL[report.team]}</span>
      <h3>{report.title}</h3>
      {report.description && <p>{report.description}</p>}
    </a>
  );
}

export default async function ReportsPage() {
  const user = await getUser();
  if (!user) redirect("/api/auth/login");

  const reports = await listReports();

  return (
    <>
      <header className="top reports-head">
        <h1>
          Berichte
          <small>Selbst erstellte MDX-Berichte mit Kennzahlen, Charts und Tabellen</small>
        </h1>
        <div className="filters">
          <ThemeToggle />
        </div>
      </header>

      {reports.length === 0 ? (
        <div className="card">
          <h3>Noch keine Berichte</h3>
          <p className="empty">Lege eine Datei unter <code>reports/&lt;slug&gt;.mdx</code> an – mit <code>title</code> und <code>team</code> im Vorspann erscheint sie hier automatisch.</p>
        </div>
      ) : (
        <div className="report-grid">
          {reports.map((r) => (
            <ReportCard key={r.slug} report={r} />
          ))}
        </div>
      )}
    </>
  );
}
