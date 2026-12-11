import { NextResponse, type NextRequest } from "next/server";
import { getUser } from "@/lib/auth";
import { ensureCubes } from "@/lib/cube/definition-store";
import { loadReport } from "@/lib/report/mdx/load";
import { listReportsFor } from "@/lib/report/reader";
import { loadReportDefinition } from "@/lib/report/editor/store";
import { anyAnalysisFromMdx } from "@/lib/report/editor/builder/spec";

export const runtime = "nodejs";

/**
 * GET /api/reports/export-all – every report the user may see as one JSON file:
 * the definitions (title, description, team, MDX body), no data. For keeping a
 * backup or moving reports to another installation; the matching "Import"
 * button on the Reports page reads exactly this shape.
 *
 * `?cube=…` restricts the bundle to the reports of one cube (the per-cube
 * "Export" button under a cube name); `?cube=other` selects the reports that
 * have no cube. Without the parameter, everything visible is exported.
 */
export async function GET(req: NextRequest) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });

  const cube = req.nextUrl.searchParams.get("cube") ?? undefined;

  await ensureCubes();
  const cards = (await listReportsFor(user)).filter((c) => !cube || (cube === "other" ? !c.cubeId : c.cubeId === cube));
  const reports: object[] = [];
  for (const card of cards) {
    const mdx =
      card.source === "editor"
        ? (await loadReportDefinition(card.slug))?.mdx
        : (await loadReport(card.slug))?.content;
    if (mdx === undefined) continue;
    const analysis = anyAnalysisFromMdx(mdx);
    reports.push({
      slug: card.slug,
      title: card.title,
      description: card.description ?? "",
      team: card.team,
      source: card.source,
      ...(card.status ? { status: card.status } : {}),
      ...(analysis ? { cube: analysis.cube, chart: analysis.chart, query: analysis.query } : {}),
      mdx,
    });
  }

  const payload = { type: "report-definitions", version: 1, ...(cube ? { cube } : {}), exportedAt: new Date().toISOString(), count: reports.length, reports };
  console.log(JSON.stringify({ event: "reports_exported_all", sub: user.sub, cube: cube ?? null, count: reports.length }));
  return new NextResponse(JSON.stringify(payload, null, 2), {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-disposition": `attachment; filename="reports-${cube ?? "all"}.json"`,
    },
  });
}
