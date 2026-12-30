import { notFound, redirect } from "next/navigation";
import { DashboardBoard } from "@/components/dashboard/DashboardBoard";
import { getUser } from "@/lib/auth";
import { parseDashboardFilterParams, type DashboardFilterOptionTeam } from "@/lib/dashboard/filters";
import { loadSpace, spaceOpenFor } from "@/lib/dashboard/spaces";
import { loadDashboard } from "@/lib/dashboard/store";
import { availableReportsFor, boardTilesWithMetaFor } from "@/lib/dashboard/tiles";
import { isDatabaseConfigured, query } from "@/lib/db/pool";
import { canEditReportsInAny } from "@/lib/roles";
import { TEAMS, teamDisplayLabel } from "@/lib/teams";

export const dynamic = "force-dynamic";

async function loadTeamOptions(userTeams: readonly string[]): Promise<DashboardFilterOptionTeam[]> {
  if (isDatabaseConfigured()) {
    try {
      const rows = await query<{ key: string; name: string }>(`SELECT key, name FROM teams ORDER BY name ASC, key ASC`);
      if (rows.length > 0) {
        return rows.map((r) => ({ key: r.key, label: r.name || teamDisplayLabel(r.key) }));
      }
    } catch {
      // fall through to default seeded/session teams
    }
  }
  const keys = [...new Set<string>([...TEAMS, ...userTeams])];
  return keys.map((key) => ({ key, label: teamDisplayLabel(key) }));
}

/**
 * One dashboard. Every tile is a saved report; its query runs here on the server
 * with the viewer's rights, exactly as on the report's own page. Optional URL
 * query params (`?period=...&from=...&to=...&team=...`) non-destructively filter
 * all compatible cube tiles without mutating saved reports or weakening `cubeScope`.
 */
export default async function DashboardPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const user = await getUser();
  if (!user) redirect("/api/auth/login");

  const [{ slug }, rawSearch] = await Promise.all([params, searchParams]);
  const dashboard = await loadDashboard(slug);
  if (!dashboard) notFound();
  const space = dashboard.space ? await loadSpace(dashboard.space) : null;
  if (space && !spaceOpenFor(user, space)) notFound();
  const canEdit = canEditReportsInAny(user, user.teams);
  const filterState = parseDashboardFilterParams(rawSearch, dashboard.filters);

  const [{ tiles, filterMeta }, available, teamOptions] = await Promise.all([
    boardTilesWithMetaFor(user, dashboard.tiles, filterState),
    canEdit ? availableReportsFor(user) : Promise.resolve([]),
    loadTeamOptions(user.teams),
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
      filterConfig={dashboard.filters}
      filterState={filterState}
      filterMeta={filterMeta}
      teamOptions={teamOptions}
    />
  );
}
