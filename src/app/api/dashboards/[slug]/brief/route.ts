import { NextResponse, type NextRequest } from "next/server";
import { getUser } from "@/lib/auth";
import { getConfig } from "@/lib/config";
import { RELATIVE_TIME_PRESETS } from "@/lib/cube/time";
import {
  dashboardFilterQueryString,
  hasActiveDashboardFilter,
  parseDashboardFilterParams,
} from "@/lib/dashboard/filters";
import { loadSpace, spaceOpenFor } from "@/lib/dashboard/spaces";
import { loadDashboard } from "@/lib/dashboard/store";
import { boardTilesWithMetaFor } from "@/lib/dashboard/tiles";
import { loadBrandExportContext } from "@/lib/export/brand-assets";
import { renderExecutiveBriefHtml, type BriefLocale, type BriefSection } from "@/lib/export/brief";
import { teamDisplayLabel } from "@/lib/teams";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PRESET_LABEL = new Map<string, string>(RELATIVE_TIME_PRESETS.map((p) => [p.id, p.label]));

const BRIEF_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";

function safeFilenameSlug(slug: string): string {
  return slug.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "dashboard";
}

function buildFilterSummary(
  state: ReturnType<typeof parseDashboardFilterParams>,
  locale: BriefLocale,
): string | undefined {
  if (!hasActiveDashboardFilter(state)) return undefined;
  const parts: string[] = [];
  if (state.period === "custom" && (state.from || state.to)) {
    const lbl = locale === "en" ? "Period" : "Zeitraum";
    parts.push(`${lbl}: ${state.from ?? "…"} – ${state.to ?? "…"}`);
  } else if (state.period && state.period !== "custom") {
    const lbl = locale === "en" ? "Period" : "Zeitraum";
    parts.push(`${lbl}: ${PRESET_LABEL.get(state.period) ?? state.period}`);
  }
  if (state.team) {
    parts.push(`Team: ${teamDisplayLabel(state.team)}`);
  }
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

/**
 * GET /api/dashboards/{slug}/brief
 *
 * Exports a dashboard as a self-contained, white-label branded Executive Brief HTML
 * document (zero `<script>`, embedded brand logo + inline vector SVG charts + full tables),
 * honoring Space RBAC, per-tile `loadViewReport` / `cubeScope` isolation, and any active
 * global URL filter parameters (`?period=&from=&to=&team=`).
 */
export async function GET(req: NextRequest, ctx: { params: Promise<{ slug: string }> }) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });

  const { slug } = await ctx.params;
  const dashboard = await loadDashboard(slug);
  if (!dashboard) return NextResponse.json({ error: "Dashboard nicht gefunden." }, { status: 404 });

  const space = dashboard.space ? await loadSpace(dashboard.space) : null;
  if (space && !spaceOpenFor(user, space)) {
    return NextResponse.json({ error: "Dashboard nicht gefunden." }, { status: 404 });
  }

  const sp = req.nextUrl.searchParams;
  const rawSearch: Record<string, string> = {};
  sp.forEach((v, k) => {
    rawSearch[k] = v;
  });

  const filterState = parseDashboardFilterParams(rawSearch, dashboard.filters);
  const locale: BriefLocale = sp.get("locale")?.toLowerCase() === "en" ? "en" : "de";
  const download = sp.get("download") === "1" || sp.get("download") === "true";

  const [{ tiles }, exportCtx] = await Promise.all([
    boardTilesWithMetaFor(user, dashboard.tiles, filterState),
    loadBrandExportContext(),
  ]);

  const appUrl = getConfig().APP_URL.replace(/\/+$/, "");
  const qs = dashboardFilterQueryString(filterState, dashboard.filters);
  const sourceUrl = `${appUrl}/dashboards/${encodeURIComponent(dashboard.slug)}${qs}`;

  const sections: BriefSection[] = tiles
    .filter((tile) => !tile.report.startsWith("@"))
    .map((tile) => ({
      title: tile.title ?? (locale === "en" ? "Unavailable report" : "Nicht verfügbarer Report"),
      description: tile.description,
      chartKind: tile.chart,
      result: tile.result ?? null,
      error: tile.error,
      reportUrl: tile.title ? `${appUrl}/reports/${encodeURIComponent(tile.report)}` : undefined,
    }));

  const nowIso = new Date().toISOString();
  const html = renderExecutiveBriefHtml({
    kind: "dashboard",
    title: dashboard.title,
    description: dashboard.description || undefined,
    brand: exportCtx.brand,
    palette: exportCtx.palette,
    generatedAtIso: nowIso,
    filterSummary: buildFilterSummary(filterState, locale),
    sourceUrl,
    locale,
    sections,
  });

  const day = nowIso.slice(0, 10);
  const headers: Record<string, string> = {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": BRIEF_CSP,
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
  };
  if (download) {
    headers["content-disposition"] = `attachment; filename="${safeFilenameSlug(dashboard.slug)}-brief-${day}.html"`;
  }

  return new NextResponse(html, { status: 200, headers });
}
