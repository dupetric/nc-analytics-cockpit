import { notFound, redirect } from "next/navigation";
import { ReportEditorShell } from "@/components/report/ReportEditorShell";
import { getUser } from "@/lib/auth";
import { CUBES } from "@/lib/cube/cubes";
import { ensureCubes } from "@/lib/cube/definition-store";
import { canEditReportsIn, isAdmin } from "@/lib/roles";
import { loadEditorReport } from "@/lib/report/reader";
import { starterMdx } from "@/lib/report/editor/blocks";
import { analysisFromMdx } from "@/lib/report/editor/builder/spec";
import { sqlReportFromMdx } from "@/lib/sql/guard";

export const dynamic = "force-dynamic";

/**
 * WG1-A – the single-page report editor (`/reports/editor/[slug]`).
 *
 * The visual editor is the DEFAULT view (its "Visuell" tab); the MDX source
 * editor is integrated as the "Quelltext" tab on the same page. The old
 * `/visual` sub-route is a backward-compat redirect now.
 *
 * Three start cases (same decision as the old /visual page, same expressions):
 * 1. restored – the stored body is a single buildable `<QueryCube … />`
 *    artifact (`visualConfigFromMdx` non-null).
 * 2. fresh – not restored AND the body is empty or still the untouched
 *    starter body (`starterMdx()`, which only drafts created before
 *    2026-11-30 contain; new drafts start empty). The shell opens a fresh
 *    report with an empty body in both tabs.
 * 3. hand – anything else (hand-authored MDX; defaults to the "Quelltext"
 *    tab so hand-written reports are not silently re-projected).
 *
 * Both editors share ONE state (owned by ReportEditorShell), so the tabs can
 * never diverge.
 */
export default async function EditorPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ cube?: string }>;
}) {
  const user = await getUser();
  if (!user) redirect("/api/auth/login");

  const { slug } = await params;
  const [def, sp] = await Promise.all([loadEditorReport(user, slug), searchParams]);
  if (!def) notFound();

  const editableTeams = user.teams.filter((t) => canEditReportsIn(user, t));
  // stored cubes must be known before the report body is read
  await ensureCubes();
  const cubes = [...CUBES];
  // "New report" under a cube name passes ?cube=…; it only ever applies to a fresh draft
  const initialCube = sp.cube && cubes.some((c) => c.id === sp.cube) ? sp.cube : undefined;

  const restored = analysisFromMdx(def.mdx) !== null;
  const isSql = !restored && sqlReportFromMdx(def.mdx) !== null;
  const fresh =
    !restored && !isSql && (def.mdx.trim().length === 0 || def.mdx.trim() === starterMdx().trim());
  const mode: "restored" | "sql" | "fresh" | "hand" = restored
    ? "restored"
    : isSql
      ? "sql"
      : fresh
        ? "fresh"
        : "hand";

  return (
    <ReportEditorShell
      back={{ href: "/reports", label: "All reports" }}
      def={def}
      editableTeams={editableTeams}
      mode={mode}
      cubes={cubes}
      initialCube={initialCube}
      isAdmin={isAdmin(user.role)}
    />
  );
}
