import { NextResponse } from "next/server";
import { getUser } from "@/lib/auth";
import { ensureCubes } from "@/lib/cube/definition-store";
import { loadReport } from "@/lib/report/mdx/load";
import { listReportsFor } from "@/lib/report/reader";
import { loadReportDefinition } from "@/lib/report/editor/store";
import { analysisFromMdx } from "@/lib/report/editor/builder/spec";

export const runtime = "nodejs";

/**
 * GET /api/reports/export-all – every report the user may see as one JSON file:
 * the definitions (title, description, team, MDX body), no data. For keeping a
 * backup or moving reports to another installation; the matching "Import
 * reports" button on the Reports page reads exactly this shape.
 */
export async function GET() {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });

  await ensureCubes();
  const cards = await listReportsFor(user);
  const reports: object[] = [];
  for (const card of cards) {
    const mdx =
      card.source === "editor"
        ? (await loadReportDefinition(card.slug))?.mdx
        : (await loadReport(card.slug))?.content;
    if (mdx === undefined) continue;
    const analysis = analysisFromMdx(mdx);
    reports.push({
      slug: card.slug,
      title: card.title,
      description: card.description ?? "",
      team: card.team,
      source: card.source,
      ...(card.status ? { status: card.status } : {}),
      ...(analysis ? { cube: analysis.cube, chart: analysis.chart, showTable: analysis.showTable, query: analysis.query } : {}),
      mdx,
    });
  }

  const payload = { type: "report-definitions", version: 1, exportedAt: new Date().toISOString(), count: reports.length, reports };
  console.log(JSON.stringify({ event: "reports_exported_all", sub: user.sub, count: reports.length }));
  return new NextResponse(JSON.stringify(payload, null, 2), {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-disposition": 'attachment; filename="reports-all.json"',
    },
  });
}
