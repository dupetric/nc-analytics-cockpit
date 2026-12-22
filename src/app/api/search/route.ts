import { NextResponse, type NextRequest } from "next/server";
import { getTranslations } from "next-intl/server";
import { getUser } from "@/lib/auth";
import { listDashboards } from "@/lib/dashboard/store";
import { listReportsFor } from "@/lib/report/reader";
import { pick, SEARCH_MIN, type SearchResult } from "@/lib/search";

export const runtime = "nodejs";

/**
 * GET /api/search?q=… – the search in the top bar: reports and dashboards whose
 * title (or description, owner) matches. Only what the user may open: reports
 * through `listReportsFor` (team, folder roles, private), dashboards like the
 * Dashboards page (everyone who is signed in sees all of them).
 */
export async function GET(req: NextRequest) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });

  const q = (req.nextUrl.searchParams.get("q") ?? "").slice(0, 100);
  if (q.trim().length < SEARCH_MIN) return NextResponse.json({ reports: [], dashboards: [] } satisfies SearchResult);

  const [reports, dashboards, t] = await Promise.all([listReportsFor(user), listDashboards(), getTranslations("workspace")]);
  const result: SearchResult = {
    reports: pick(q, reports, (r) => ({ title: r.title, other: [r.description, r.ownerName] })).map((r) => ({
      href: r.status === "draft" ? `/reports/editor/${r.slug}` : `/reports/${r.slug}`,
      title: r.title,
      meta: [r.status === "draft" ? t("draft") : null, r.ownerName].filter(Boolean).join(" · ") || undefined,
    })),
    dashboards: pick(q, dashboards, (d) => ({ title: d.title, other: [d.description, d.ownerName] })).map((d) => ({
      href: `/dashboards/${d.slug}`,
      title: d.title,
      meta: d.tiles.length === 1 ? "1 Report" : `${d.tiles.length} Reports`,
    })),
  };
  return NextResponse.json(result, { headers: { "cache-control": "no-store" } });
}
