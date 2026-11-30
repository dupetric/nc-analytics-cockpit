import Link from "next/link";
import { redirect } from "next/navigation";
import { PageHead } from "@/components/PageHead";
import { NewDashboardButton } from "@/components/dashboard/NewDashboardButton";
import { getUser } from "@/lib/auth";
import { listDashboards, placeTiles } from "@/lib/dashboard/store";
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
      <PageHead
        title="Dashboards"
        lede="Mehrere veröffentlichte Reports auf einer Seite – zum Draufschauen statt Zusammensuchen."
        actions={canEdit ? <NewDashboardButton /> : undefined}
      />

      {dashboards.length === 0 ? (
        <div className="card db-empty">
          <h3>Noch keine Dashboards</h3>
          <p className="empty">
            Ein Dashboard stellt veröffentlichte Reports nebeneinander.{" "}
            {canEdit ? "Lege eines an und füge Reports hinzu." : "Sobald jemand eines anlegt, erscheint es hier."}
          </p>
          {canEdit && <NewDashboardButton />}
        </div>
      ) : (
        <div className="db-list">
          {dashboards.map((d) => {
            const placed = placeTiles(d.tiles);
            const rows = Math.max(4, ...placed.map((t) => t.y + t.h));
            return (
              <Link key={d.slug} href={`/dashboards/${d.slug}`} className="db-card">
                {placed.length === 0 ? (
                  <div className="db-thumb empty" aria-hidden="true">
                    <span>Noch leer</span>
                  </div>
                ) : (
                  <div className="db-thumb" aria-hidden="true" style={{ gridTemplateRows: `repeat(${rows}, 1fr)` }}>
                    {placed.map((t) => (
                      <span key={t.id} style={{ gridColumn: `${t.x + 1} / span ${t.w}`, gridRow: `${t.y + 1} / span ${t.h}` }} />
                    ))}
                  </div>
                )}
                <div className="db-card-body">
                  <h3>{d.title}</h3>
                  {d.description && <p className="db-card-desc">{d.description}</p>}
                  <p className="db-card-meta">
                    <span>{placed.length === 1 ? "1 Report" : `${placed.length} Reports`}</span>
                    <span title={`von ${d.ownerName}`}>Geändert am {DAY.format(new Date(d.updatedAt))}</span>
                  </p>
                </div>
              </Link>
            );
          })}
        </div>
      )}
    </>
  );
}
