import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { ThemeToggle } from "@/components/ThemeToggle";
import { DashboardBoard, type AvailableReport, type BoardTile } from "@/components/dashboard/DashboardBoard";
import { getUser } from "@/lib/auth";
import { ensureCubes } from "@/lib/cube/definition-store";
import { runCubeForViewer } from "@/lib/cube/resolve";
import { loadDashboard, placeTiles } from "@/lib/dashboard/store";
import { analysisFromMdx } from "@/lib/report/editor/builder/spec";
import { listReportsFor, loadViewReport } from "@/lib/report/reader";
import { canEditReportsInAny } from "@/lib/roles";

export const dynamic = "force-dynamic";

/**
 * One dashboard. Every tile is a saved report; its query runs here on the server
 * with the viewer's rights, exactly as on the report's own page. A report the
 * viewer may not see (or that was withdrawn) shows as "nicht verfügbar".
 */
export default async function DashboardPage({ params }: { params: Promise<{ slug: string }> }) {
  const user = await getUser();
  if (!user) redirect("/api/auth/login");

  const { slug } = await params;
  const dashboard = await loadDashboard(slug);
  if (!dashboard) notFound();
  await ensureCubes();

  const canEdit = canEditReportsInAny(user, user.teams);
  const tiles: BoardTile[] = await Promise.all(
    placeTiles(dashboard.tiles).map(async (tile): Promise<BoardTile> => {
      const report = await loadViewReport(user, tile.report);
      if (!report) return { ...tile, title: null };
      const base = { ...tile, title: report.meta.title, description: report.meta.description };
      const analysis = analysisFromMdx(report.content);
      if (!analysis) return { ...base, linkOnly: true };
      const run = await runCubeForViewer(user, analysis.cube, analysis.query);
      return run.ok ? { ...base, chart: analysis.chart, showTable: analysis.showTable, result: run.result } : { ...base, error: run.error };
    }),
  );

  const available: AvailableReport[] = canEdit
    ? (await listReportsFor(user)).filter((r) => r.status !== "draft").map((r) => ({ slug: r.slug, title: r.title, chart: r.chart, cubeLabel: r.cubeLabel }))
    : [];

  return (
    <>
      <header className="top reports-head">
        <h1>
          {dashboard.title}
          {dashboard.description && <small>{dashboard.description}</small>}
        </h1>
        <div className="filters">
          <Link className="btn small" href="/dashboards">
            ← Alle Dashboards
          </Link>
          <ThemeToggle />
        </div>
      </header>
      <DashboardBoard slug={dashboard.slug} title={dashboard.title} description={dashboard.description} tiles={tiles} available={available} canEdit={canEdit} />
    </>
  );
}
