import { Suspense } from "react";
import { getTranslations } from "next-intl/server";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { PageHead } from "@/components/PageHead";
import { DashboardBrowser } from "@/components/dashboard/DashboardBrowser";
import { DashboardThumb } from "@/components/dashboard/DashboardThumb";
import { MiniChart } from "@/components/dashboard/MiniChart";
import { NewDashboardButton } from "@/components/dashboard/NewDashboardButton";
import { NewSpaceButton } from "@/components/dashboard/NewSpaceButton";
import { getUser } from "@/lib/auth";
import { browse, PREVIEW_COOKIE, spaceOf, VIEW_COOKIE } from "@/lib/dashboard/browse";
import { tilePreview } from "@/lib/dashboard/previews";
import { listSpaces, spaceOpenFor } from "@/lib/dashboard/spaces";
import { listDashboards, placeTiles, type PlacedTile } from "@/lib/dashboard/store";
import { canEditReportsInAny } from "@/lib/roles";
import type { User } from "@/lib/session";

export const dynamic = "force-dynamic";

/**
 * The thumbnail with a small chart of each report in it. It is streamed in after
 * the list (Suspense): the list shows at once with the empty boxes, and the
 * previews follow as soon as their numbers are computed.
 */
async function PreviewThumb({ user, placed }: { user: User; placed: PlacedTile[] }) {
  const previews = await Promise.all(placed.map((t) => tilePreview(user, t.report)));
  const byId = new Map(placed.map((t, i) => [t.id, previews[i]]));
  return <DashboardThumb placed={placed}>{(t) => <MiniChart preview={byId.get(t.id) ?? { kind: "empty" }} />}</DashboardThumb>;
}

/**
 * All dashboards. A dashboard shows several saved reports on one page; a space is
 * a folder for dashboards. `?space=<id>` opens a space.
 *
 * Previews are only computed for what is on screen: the dashboards of the open
 * level, and only when they are shown as tiles with "Vorschau" switched on.
 */
export default async function DashboardsPage({ searchParams }: { searchParams: Promise<{ space?: string | string[] }> }) {
  const user = await getUser();
  if (!user) redirect("/api/auth/login");

  const [rawDashboards, allSpaces, jar, params, t] = await Promise.all([
    listDashboards(),
    listSpaces(),
    cookies(),
    searchParams,
    getTranslations("workspace"),
  ]);
  const spaceById = new Map(allSpaces.map((s) => [s.id, s]));
  const spaces = allSpaces.filter((s) => spaceOpenFor(user, s));
  // Hide dashboards residing in spaces the viewer does not have role access to
  const all = rawDashboards.filter((d) => !d.space || spaceOpenFor(user, spaceById.get(d.space)));
  const wanted = typeof params.space === "string" && params.space ? params.space : null;
  const current = wanted ? (spaces.find((s) => s.id === wanted) ?? null) : null;
  // a space that was deleted or is restricted: back to the overview
  if (wanted && !current) redirect("/dashboards");

  const canEdit = canEditReportsInAny(user, user.teams);
  const view = jar.get(VIEW_COOKIE)?.value === "list" ? "list" : "grid";
  const preview = jar.get(PREVIEW_COOKIE)?.value !== "off";
  const shown = browse(all, spaces, current?.id ?? null).dashboards.map((d) => ({
    slug: d.slug,
    title: d.title,
    description: d.description,
    ownerName: d.ownerName,
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
    placed: placeTiles(d.tiles),
  }));
  const thumbs =
    view === "grid" && preview
      ? Object.fromEntries(
          shown
            .filter((d) => d.placed.length > 0)
            .map((d) => [
              d.slug,
              <Suspense key={d.slug} fallback={<DashboardThumb placed={d.placed} />}>
                <PreviewThumb user={user} placed={d.placed} />
              </Suspense>,
            ]),
        )
      : undefined;

  return (
    <>
      <PageHead
        title={t("dashboards")}
        lede={t("dashboardsIntro")}
        actions={
          canEdit ? (
            <>
              {!current && <NewSpaceButton />}
              <NewDashboardButton space={current?.id} />
            </>
          ) : undefined
        }
      />

      <DashboardBrowser
        dashboards={shown}
        spaces={browse(all, spaces, null).spaces.map((s) => ({
          ...s,
          roles: spaceById.get(s.id)?.roles ?? [],
          titles: all.filter((d) => spaceOf(d, spaces) === s.id).map((d) => d.title),
        }))}
        current={current ? { id: current.id, name: current.name, roles: current.roles } : null}
        view={view}
        preview={preview}
        thumbs={thumbs}
        canEdit={canEdit}
      />
    </>
  );
}
