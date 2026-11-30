import { Suspense } from "react";
import Link from "next/link";
import { redirect } from "next/navigation";
import { PageHead } from "@/components/PageHead";
import { MiniChart } from "@/components/dashboard/MiniChart";
import { NewDashboardButton } from "@/components/dashboard/NewDashboardButton";
import { getUser } from "@/lib/auth";
import { tilePreview } from "@/lib/dashboard/previews";
import { listDashboards, placeTiles, type PlacedTile } from "@/lib/dashboard/store";
import { canEditReportsInAny } from "@/lib/roles";
import type { User } from "@/lib/session";

export const dynamic = "force-dynamic";

const DAY = new Intl.DateTimeFormat("de-DE", { day: "2-digit", month: "2-digit", year: "numeric", timeZone: "Europe/Berlin" });

/** The layout of a dashboard in small: one box per tile, at its place on the 12-column grid. */
function Thumb({ placed, children }: { placed: PlacedTile[]; children?: (t: PlacedTile) => React.ReactNode }) {
  const rows = Math.max(4, ...placed.map((t) => t.y + t.h));
  return (
    <div className="db-thumb" aria-hidden="true" style={{ gridTemplateRows: `repeat(${rows}, 1fr)` }}>
      {placed.map((t) => (
        <span key={t.id} style={{ gridColumn: `${t.x + 1} / span ${t.w}`, gridRow: `${t.y + 1} / span ${t.h}` }}>
          {children?.(t)}
        </span>
      ))}
    </div>
  );
}

/**
 * The thumbnail with a small chart of each report in it. It is streamed in after
 * the list (Suspense): the list shows at once with the empty boxes, and the
 * previews follow as soon as their numbers are computed.
 */
async function PreviewThumb({ user, placed }: { user: User; placed: PlacedTile[] }) {
  const previews = await Promise.all(placed.map((t) => tilePreview(user, t.report)));
  const byId = new Map(placed.map((t, i) => [t.id, previews[i]]));
  return <Thumb placed={placed}>{(t) => <MiniChart preview={byId.get(t.id) ?? { kind: "empty" }} />}</Thumb>;
}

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
            return (
              <Link key={d.slug} href={`/dashboards/${d.slug}`} className="db-card">
                {placed.length === 0 ? (
                  <div className="db-thumb empty" aria-hidden="true">
                    <span>Noch leer</span>
                  </div>
                ) : (
                  <Suspense fallback={<Thumb placed={placed} />}>
                    <PreviewThumb user={user} placed={placed} />
                  </Suspense>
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
