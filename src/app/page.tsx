import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { Cockpit, type Live } from "@/components/Cockpit";
import { HomeBoard } from "@/components/dashboard/HomeBoard";
import { firstName, getUser } from "@/lib/auth";
import { canSeePerPersonIn } from "@/lib/roles";
import { loadBrand } from "@/lib/brand";
import { loadHome } from "@/lib/dashboard/home";
import { availableReportsFor, boardTilesFor } from "@/lib/dashboard/tiles";
import { loadSnapshot } from "@/lib/report/store";
import type { User } from "@/lib/session";
import { allowedScopes, isScope, SCOPE_TAB, scopeTeams, type Scope } from "@/lib/teams";
import { getSituation, leadTeamOf, liveDataConfigured } from "@/lib/tidi/situation";
// the personal report grid uses the dashboard grid and the report result views
import "./(analyze)/reports/reports.css";
import "./(analyze)/dashboards/dashboards.css";

export const dynamic = "force-dynamic";

/** Greeting by the hour in Berlin: Morgen until 11, Tag until 18, Abend after that. */
function greetingOf(now: Date): "morning" | "day" | "evening" {
  // formatToParts: "de-DE" formats a bare hour as "12 Uhr", which is not a number
  const hour = Number(
    new Intl.DateTimeFormat("en-GB", { hour: "2-digit", hourCycle: "h23", timeZone: "Europe/Berlin" })
      .formatToParts(now)
      .find((p) => p.type === "hour")?.value,
  );
  return hour >= 5 && hour < 11 ? "morning" : hour >= 11 && hour < 18 ? "day" : "evening";
}

/** Live "Aktuelle Lage" from TiDi; null when the API is not configured (sample data only). */
async function loadLive(scope: Scope): Promise<Live | null> {
  if (!liveDataConfigured()) return null;
  try {
    return { ok: true, situation: await getSituation(scope) };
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
  // Sections below "Aktuelle Lage" still use the sample report of the first selected team
  const [snapshot, live] = await Promise.all([loadSnapshot(scopeTeams(scope)[0] ?? user.teams[0]), loadLive(scope)]);
  const [brand, tDash, now] = await Promise.all([loadBrand(), getTranslations("dashboard"), Promise.resolve(new Date())]);
  // the person's own start page: their arranged reports (with their rights) and what they may add
  const [home, available] = await Promise.all([loadHome(user.sub), availableReportsFor(user)]);
  const homeTiles = await boardTilesFor(user, home.tiles);

  return (
    <Cockpit
      snapshot={snapshot}
      live={live}
      scope={scope}
      scopes={allowed.map((s) => ({ id: s, label: SCOPE_TAB[s] }))}
      scopeLabel={tDash(`scope.${scope}`)}
      canSeePerPerson={canSeePerPersonIn(user, scopeTeams(scope))}
      brandName={brand.name}
      brandLogo={brand.logo}
      title={`${tDash(`greeting.${greetingOf(now)}`)}, ${firstName(user)}!`}
      home={<HomeBoard key="home" tiles={homeTiles} available={available} />}
      hidden={home.hidden}
      subtitle={`${tDash(`scope.${scope}`)} · ${new Intl.DateTimeFormat("de-DE", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "Europe/Berlin" }).format(now)}`}
    />
  );
}
