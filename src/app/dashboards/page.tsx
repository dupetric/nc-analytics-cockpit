import Link from "next/link";
import { redirect } from "next/navigation";
import { ThemeToggle } from "@/components/ThemeToggle";
import { NewDashboardButton } from "@/components/dashboard/NewDashboardButton";
import { getUser } from "@/lib/auth";
import { listDashboards } from "@/lib/dashboard/store";
import { canEditReportsInAny } from "@/lib/roles";

export const dynamic = "force-dynamic";

const DAY = new Intl.DateTimeFormat("de-DE", { day: "2-digit", month: "2-digit", year: "numeric", timeZone: "Europe/Berlin" });

/** All dashboards. A dashboard shows several saved reports on one page. */
export default async function DashboardsPage() {
  const user = await getUser();
  if (!user) redirect("/api/auth/login");

  const dashboards = await listDashboards();
  const canEdit = canEditReportsInAny(user, user.teams);

  return (
    <>
      <header className="top reports-head">
        <h1>
          Dashboards
        </h1>
        <div className="filters">
          {canEdit && <NewDashboardButton />}
          <ThemeToggle />
        </div>
      </header>

      {dashboards.length === 0 ? (
        <div className="card rl-empty">
          <h3>Noch keine Dashboards</h3>
          <p className="empty">
            Ein Dashboard stellt veröffentlichte Reports nebeneinander.{" "}
            {canEdit ? "Lege über „+ Neues Dashboard“ eines an und füge Reports hinzu." : "Sobald jemand eines anlegt, erscheint es hier."}
          </p>
        </div>
      ) : (
        <div className="rl-grid">
          {dashboards.map((d) => (
            <Link key={d.slug} href={`/dashboards/${d.slug}`} className="card dm-card">
              <div className="dm-card-head">
                <h3>{d.title}</h3>
              </div>
              <p className="sub">{d.description || "Ohne Beschreibung."}</p>
              <span className="dm-muted">
                Geändert {DAY.format(new Date(d.updatedAt))} · {d.ownerName}
              </span>
            </Link>
          ))}
        </div>
      )}
    </>
  );
}
