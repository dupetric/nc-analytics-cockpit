import { notFound, redirect } from "next/navigation";
import { DashboardBoard } from "@/components/dashboard/DashboardBoard";
import { getUser } from "@/lib/auth";
import { loadSpace, spaceOpenFor } from "@/lib/dashboard/spaces";
import { loadDashboard } from "@/lib/dashboard/store";
import { availableReportsFor, boardTilesFor } from "@/lib/dashboard/tiles";
import { canEditReportsInAny } from "@/lib/roles";

export const dynamic = "force-dynamic";

/**
 * One dashboard. Every tile is a saved report; its query runs here on the server
 * with the viewer's rights, exactly as on the report's own page. A report the
 * viewer may not see (or that was withdrawn) shows as "nicht verfügbar".
 */
export default async function DashboardPage({ params }: { params: Promise<{ slug: string }> }) {
  const user = await getUser();
  if (!user) redirect("/api/auth/login");

  const { slug } = await params;
  const dashboard = await loadDashboard(slug);
  if (!dashboard) notFound();
  const space = dashboard.space ? await loadSpace(dashboard.space) : null;
  if (space && !spaceOpenFor(user, space)) notFound();
  const canEdit = canEditReportsInAny(user, user.teams);
  const [tiles, available] = await Promise.all([
    boardTilesFor(user, dashboard.tiles),
    canEdit ? availableReportsFor(user) : Promise.resolve([]),
  ]);

  return (
    // the board renders the page head itself: its actions depend on the edit mode
    <DashboardBoard
      slug={dashboard.slug}
      title={dashboard.title}
      description={dashboard.description}
      tiles={tiles}
      available={available}
      canEdit={canEdit}
      back={space ? { href: `/dashboards?space=${space.id}`, label: space.name } : undefined}
    />
  );
}
