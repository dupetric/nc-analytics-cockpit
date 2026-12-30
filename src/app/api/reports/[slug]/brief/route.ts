import { NextResponse, type NextRequest } from "next/server";
import { getUser } from "@/lib/auth";
import { getConfig } from "@/lib/config";
import { ensureCubes } from "@/lib/cube/definition-store";
import { resolveReportCubes } from "@/lib/cube/resolve";
import { loadBrandExportContext } from "@/lib/export/brand-assets";
import { renderExecutiveBriefHtml, type BriefLocale, type BriefSection } from "@/lib/export/brief";
import { anyAnalysisFromMdx } from "@/lib/report/editor/builder/spec";
import { loadEditorReport, loadViewReport } from "@/lib/report/reader";
import { sqlReportFromMdx } from "@/lib/sql/guard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const BRIEF_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";

function safeFilenameSlug(slug: string): string {
  return slug.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "report";
}

/**
 * GET /api/reports/{slug}/brief
 *
 * Exports a report as a self-contained, white-label branded Executive Brief HTML
 * document (zero `<script>`, embedded brand logo + inline vector SVG chart + full table),
 * strictly enforcing viewer authorization, `cubeScope`, and the ClickHouse SQL sandbox.
 */
export async function GET(req: NextRequest, ctx: { params: Promise<{ slug: string }> }) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });

  const { slug } = await ctx.params;
  await ensureCubes();

  const view = await loadViewReport(user, slug);
  const draft = view ? null : await loadEditorReport(user, slug);
  const title = view?.meta.title ?? draft?.title;
  const description = view?.meta.description ?? draft?.description;
  const content = view?.content ?? draft?.mdx;

  if (title === undefined || content === undefined) {
    return NextResponse.json({ error: "Report nicht gefunden." }, { status: 404 });
  }

  const sp = req.nextUrl.searchParams;
  const locale: BriefLocale = sp.get("locale")?.toLowerCase() === "en" ? "en" : "de";
  const download = sp.get("download") === "1" || sp.get("download") === "true";

  const [cubeResults, exportCtx] = await Promise.all([
    resolveReportCubes(user, content),
    loadBrandExportContext(),
  ]);

  const analysis = anyAnalysisFromMdx(content);
  const sqlReport = analysis ? null : sqlReportFromMdx(content);
  const singleChart = analysis?.chart ?? sqlReport?.chart;

  const entries = Object.values(cubeResults);
  const sections: BriefSection[] =
    entries.length > 0
      ? entries.map((ans, idx) => ({
          title:
            entries.length === 1
              ? title
              : ans.ok
                ? ans.result.cubeLabel || `${title} (${idx + 1})`
                : `${title} (${idx + 1})`,
          chartKind: entries.length === 1 ? singleChart : "table",
          result: ans.ok ? ans.result : null,
          error: ans.ok ? undefined : ans.error,
          pageLine: ans.ok ? ans.pageLine : undefined,
        }))
      : [
          {
            title,
            description:
              locale === "en"
                ? "This report does not contain a tabular cube or SQL query."
                : "Dieser Report enthält keine tabellarische Cube- oder SQL-Abfrage.",
            result: null,
          },
        ];

  const appUrl = getConfig().APP_URL.replace(/\/+$/, "");
  const sourceUrl = `${appUrl}/reports/${encodeURIComponent(slug)}`;
  const nowIso = new Date().toISOString();

  const html = renderExecutiveBriefHtml({
    kind: "report",
    title,
    description: description || undefined,
    brand: exportCtx.brand,
    palette: exportCtx.palette,
    generatedAtIso: nowIso,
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
    headers["content-disposition"] = `attachment; filename="${safeFilenameSlug(slug)}-brief-${day}.html"`;
  }

  return new NextResponse(html, { status: 200, headers });
}
