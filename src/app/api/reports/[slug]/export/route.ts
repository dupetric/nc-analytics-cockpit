import { NextResponse, type NextRequest } from "next/server";
import { getUser } from "@/lib/auth";
import { ensureCubes } from "@/lib/cube/definition-store";
import { analysisFromMdx } from "@/lib/report/editor/builder/spec";
import { loadEditorReport, loadViewReport } from "@/lib/report/reader";

export const runtime = "nodejs";

/**
 * GET /api/reports/{slug}/export – the definition of a report as a JSON file:
 * what it shows and how, without any data. For keeping a copy or moving a report
 * to another installation. Available to everyone who may open the report.
 */
export async function GET(_req: NextRequest, ctx: { params: Promise<{ slug: string }> }) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });

  const { slug } = await ctx.params;
  await ensureCubes();
  const draft = await loadEditorReport(user, slug);
  const view = draft ? null : await loadViewReport(user, slug);
  const title = draft?.title ?? view?.meta.title;
  const mdx = draft?.mdx ?? view?.content;
  if (title === undefined || mdx === undefined) return NextResponse.json({ error: "Report nicht gefunden." }, { status: 404 });

  const analysis = analysisFromMdx(mdx);
  const definition = {
    type: "report-definition",
    version: 1,
    slug,
    title,
    description: draft?.description ?? view?.meta.description ?? "",
    ...(analysis ? { cube: analysis.cube, chart: analysis.chart, showTable: analysis.showTable, query: analysis.query } : {}),
    mdx,
    exportedAt: new Date().toISOString(),
  };
  console.log(JSON.stringify({ event: "report_definition_exported", sub: user.sub, slug }));
  return new NextResponse(JSON.stringify(definition, null, 2), {
    headers: { "content-type": "application/json; charset=utf-8", "content-disposition": `attachment; filename="${slug}.report.json"` },
  });
}
