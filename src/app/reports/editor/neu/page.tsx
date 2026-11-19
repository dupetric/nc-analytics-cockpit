import Link from "next/link";
import { redirect } from "next/navigation";
import { ThemeToggle } from "@/components/ThemeToggle";
import { NewReportForm } from "@/components/report/NewReportForm";
import { getUser } from "@/lib/auth";
import { canEditReportsInAny } from "@/lib/roles";

export const dynamic = "force-dynamic";

export default async function NewReportPage() {
  const user = await getUser();
  if (!user) redirect("/api/auth/login");
  if (!canEditReportsInAny(user, user.teams)) redirect("/reports");

  return (
    <>
      <header className="top reports-head">
        <h1>
          Neuer Report
          <small>Lege einen Bericht an und arbeite direkt im Editor weiter</small>
        </h1>
        <div className="filters">
          <Link className="btn small" href="/reports">
            Zurück zu Reports
          </Link>
          <ThemeToggle />
        </div>
      </header>

      <p className="crumbs">
        <Link href="/reports">Alle Reports</Link> · Neuer Report
      </p>

      <NewReportForm teams={user.teams} />
    </>
  );
}
