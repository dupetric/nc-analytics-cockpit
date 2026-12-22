import { redirect } from "next/navigation";
import { getLocale, getTranslations } from "next-intl/server";
import { Cockpit, type Live } from "@/components/Cockpit";
import { getUser } from "@/lib/auth";
import { maySeeHomeMembers, visibleHomeSituation, visibleHomeSnapshot } from "@/lib/dashboard/home-viewer";
import { loadHome } from "@/lib/dashboard/home";
import { availableReportsFor, boardTilesFor } from "@/lib/dashboard/tiles";
import { loadSnapshot } from "@/lib/report/store";
import type { User } from "@/lib/session";
import { allowedScopes, isScope, isTeam, type Scope } from "@/lib/teams";
import { getSituation, leadTeamOf, liveDataConfigured } from "@/lib/tidi/situation";
// the personal report grid uses the dashboard grid and the report result views
import "./(analyze)/reports/reports.css";
import "./(analyze)/dashboards/dashboards.css";

export const dynamic = "force-dynamic";

/** Live "Aktuelle Lage" from TiDi; null when the API is not configured (sample data only). */
async function loadLive(scope: Scope, members: boolean): Promise<Live | null> {
  if (!liveDataConfigured()) return null;
  try {
    return { ok: true, situation: visibleHomeSituation(await getSituation(scope), members) };
  } catch (err) {
    console.error(JSON.stringify({ event: "tidi_situation_failed", scope, error: String(err) }));
    return { ok: false };
  }
}

/** Default selection: the team the person leads in TiDi, else their first team. */
async function defaultScope(user: User, allowed: Scope[]): Promise<Scope> {
  const lead = await leadTeamOf(user.email).catch(() => null);
  return lead && allowed.includes(lead) ? lead : allowed.find((s) => s !== "both") ?? allowed[0];
}

export default async function Page({ searchParams }: { searchParams: Promise<{ team?: string }> }) {
  const user = await getUser();
  if (!user) redirect("/api/auth/login");

  const allowed = allowedScopes(user);
  const { team: requested } = await searchParams;
  const scope = isScope(requested) && allowed.includes(requested) ? requested : await defaultScope(user, allowed);
  const members = maySeeHomeMembers(user, scope);
  // A stored report belongs to one team. Never substitute it for live or multi-team totals.
  const [snapshot, live, tDash, locale, homeTiles, available] = await Promise.all([
    !liveDataConfigured() && isTeam(scope) ? loadSnapshot(scope).then(s => visibleHomeSnapshot(s, members)) : null,
    loadLive(scope, members),
    getTranslations("dashboard"),
    getLocale(),
    loadHome(user.sub).then(home => boardTilesFor(user, home.tiles)),
    availableReportsFor(user),
  ]);
  const now = new Date();

  return (
    <Cockpit
      snapshot={snapshot}
      live={live}
      scope={scope}
      allowed={allowed}
      scopeLabel={tDash(`scope.${scope}`)}
      canSeePerPerson={members}
      title={tDash("cockpit.operations")}
      homeTiles={homeTiles}
      available={available}
      subtitle={new Intl.DateTimeFormat(locale, { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "Europe/Berlin" }).format(now)}
    />
  );
}
