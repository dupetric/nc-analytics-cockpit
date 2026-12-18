import { notFound, redirect } from "next/navigation";
import { compileMDX } from "next-mdx-remote/rsc";
import "../../(analyze)/reports/reports.css";
import { getUser } from "@/lib/auth";
import { mdReportComponents } from "@/lib/report/mdx/allowlist";
import { ReportDataProvider } from "@/lib/report/mdx/context";
import { loadEditorReport } from "@/lib/report/reader";
import { isTeam } from "@/lib/teams";
import { loadSnapshot } from "@/lib/report/store";
import { renderReportError } from "@/lib/report/editor/validate";
import { resolveReportCubes } from "@/lib/cube/resolve";
import { canSeePerPersonIn } from "@/lib/roles";

export const dynamic = "force-dynamic";

/**
 * Standalone preview for the report editor (rendered in an iframe). It is NOT
 * part of the reports layout (no side nav) and requires editor access
 * (`report_editor` in the report's team / admin). Rendering goes through the
 * same allowlisted server compile as the public view – never client-side MDX.
 * A report that does not pass the render check is shown as an error card
 * instead of a 500, so the author sees exactly what is wrong.
 */
export default async function ReportPreviewPage({ params }: { params: Promise<{ slug: string }> }) {
  const user = await getUser();
  if (!user) redirect("/api/auth/login");

  const { slug } = await params;
  const def = await loadEditorReport(user, slug);
  if (!def) notFound();

  const validationError = await renderReportError(def.mdx);
  if (validationError) {
    return (
      <div className="card preview-error">
        <h3>MDX lässt sich noch nicht rendern</h3>
        <p className="empty">{validationError}</p>
      </div>
    );
  }

  const [fullSnapshot, cubeResults] = await Promise.all([
    isTeam(def.team) ? loadSnapshot(def.team) : Promise.resolve(null),
    resolveReportCubes(user, def.mdx),
  ]);
  // Per-person rows never leave the server for viewers without the per-person right
  const snapshot = fullSnapshot && !canSeePerPersonIn(user, [def.team]) ? { ...fullSnapshot, members: [] } : fullSnapshot;
  const { content } = await compileMDX({
    source: def.mdx,
    components: mdReportComponents,
  });

  return (
    <div className="mdx preview">
      <ReportDataProvider team={isTeam(def.team) ? def.team : "basic"} snapshot={snapshot} cubeResults={cubeResults} report={{ title: def.title, description: def.description }}>
        {content}
      </ReportDataProvider>
    </div>
  );
}
