import type { User } from "@/lib/session";
import type { Team } from "@/lib/teams";
import { canEditReportsIn } from "@/lib/roles";
import { loadReport, listReports, type ReportMeta, type Report } from "@/lib/report/mdx/load";
import {
  loadReportDefinition,
  listReportDefinitions,
  type EditorReportDef,
} from "@/lib/report/editor/store";

/**
 * Issue #3 – auth-aware read layer for the Reports area.
 *
 * Combines the two sources of reports:
 *  - VCS reports (`reports/*.mdx`, Issue #6) – code-reviewed, always visible to
 *    anyone with the team in their session,
 *  - editor reports (Issue #3) – visibility per report: *published* for everyone
 *    with team access, *drafts* only for report_editors/admins of that team.
 *
 * Every page and route in `/reports` reads through here so the access rules are
 * enforced in exactly one place.
 */

export type ReportSource = "vcs" | "editor";

export type ReportCard = {
  slug: string;
  title: string;
  description?: string;
  team: Team;
  source: ReportSource;
  status?: "draft" | "published";
  /** Whether the current user may open this report in the editor. */
  editable: boolean;
  ownerName?: string;
};

export type ViewReport = {
  meta: {
    slug: string;
    title: string;
    description?: string;
    team: Team;
    source: ReportSource;
    editable: boolean;
    status?: "draft" | "published";
    ownerName?: string;
  };
  content: string;
};

function canViewTeam(user: User, team: Team): boolean {
  return user.teams.includes(team);
}

function editorCard(user: User, def: EditorReportDef): ReportCard {
  const editable = canEditReportsIn(user, def.team);
  return {
    slug: def.slug,
    title: def.title,
    description: def.description,
    team: def.team,
    source: "editor",
    status: def.status,
    editable,
    ownerName: def.ownerName,
  };
}

function vcsCard(user: User, meta: ReportMeta): ReportCard {
  return {
    slug: meta.slug,
    title: meta.title,
    description: meta.description,
    team: meta.team,
    source: "vcs",
    editable: canEditReportsIn(user, meta.team),
    status: undefined,
  };
}

/** All reports the user may see, VCS + editor, sorted by title (German collation). */
export async function listReportsFor(user: User): Promise<ReportCard[]> {
  const [vcs, defs] = await Promise.all([listReports(), listReportDefinitions()]);
  const cards: ReportCard[] = [];
  for (const meta of vcs) if (canViewTeam(user, meta.team)) cards.push(vcsCard(user, meta));
  for (const def of defs) {
    const visible =
      def.status === "published" ? canViewTeam(user, def.team) : canEditReportsIn(user, def.team);
    if (visible) cards.push(editorCard(user, def));
  }
  cards.sort((a, b) => a.title.localeCompare(b.title, "de"));
  return cards;
}

/**
 * Loads a report for the public view page: published editor reports and VCS
 * reports, both gated on team access. Drafts return null (they live behind the
 * editor; use `loadEditorReport`).
 */
export async function loadViewReport(user: User, slug: string): Promise<ViewReport | null> {
  const def = await loadReportDefinition(slug);
  if (def) {
    if (def.status !== "published" || !canViewTeam(user, def.team)) return null;
    return {
      meta: {
        slug: def.slug,
        title: def.title,
        description: def.description,
        team: def.team,
        source: "editor",
        editable: canEditReportsIn(user, def.team),
        status: def.status,
        ownerName: def.ownerName,
      },
      content: def.mdx,
    };
  }

  const report: Report | null = await loadReport(slug);
  if (!report || !canViewTeam(user, report.meta.team)) return null;
  return {
    meta: {
      slug: report.meta.slug,
      title: report.meta.title,
      description: report.meta.description,
      team: report.meta.team,
      source: "vcs",
      editable: canEditReportsIn(user, report.meta.team),
    },
    content: report.content,
  };
}

/**
 * Loads an editor report for editing/preview, regardless of status. Only
 * available to report_editors of the team (or admin).
 */
export async function loadEditorReport(user: User, slug: string): Promise<EditorReportDef | null> {
  const def = await loadReportDefinition(slug);
  if (!def) return null;
  return canEditReportsIn(user, def.team) ? def : null;
}
