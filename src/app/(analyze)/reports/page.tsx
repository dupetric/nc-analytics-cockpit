import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { PageHead } from "@/components/PageHead";
import { NewReportButton } from "@/components/report/NewReportButton";
import { ReportBrowser } from "@/components/report/ReportBrowser";
import { ReportChat } from "@/components/report/ReportChat";
import { getUser } from "@/lib/auth";
import { isBuiltinCube } from "@/lib/cube/builtin";
import { CUBES } from "@/lib/cube/cubes";
import { listDefinitions, listSourceTables, sourceFileSize } from "@/lib/cube/definition-store";
import { folderOpenFor, listFolders } from "@/lib/report/folders";
import { listReportsFor } from "@/lib/report/reader";
import { canEditReportsIn } from "@/lib/roles";

export const dynamic = "force-dynamic";

/** Analyze → Reports: all reports the user may see, grouped by cube and folder. */
export default async function ReportsPage() {
  const user = await getUser();
  if (!user) redirect("/api/auth/login");

  // listReportsFor also loads the cubes from "Source Data" into the registry
  const [reports, folders, definitions, sources, t] = await Promise.all([
    listReportsFor(user),
    listFolders(),
    listDefinitions(),
    listSourceTables(),
    getTranslations("workspace"),
  ]);
  const defaultTeam = user.teams.filter((t) => canEditReportsIn(user, t))[0];
  const defsById = new Map(definitions.map((d) => [d.id, d]));
  const sourcesById = new Map(sources.map((s) => [s.id, s]));
  const cubes = await Promise.all(
    CUBES.map(async (c) => {
      const def = defsById.get(c.id);
      const builtin = def ? def.builtin : isBuiltinCube(c.id);
      if (builtin) return { id: c.id, label: c.label, builtin: true };
      const source = def ? sourcesById.get(def.source) : undefined;
      const sizeBytes = def ? await sourceFileSize(def.source) : undefined;
      return {
        id: c.id,
        label: c.label,
        builtin: false,
        ...(sizeBytes !== undefined ? { sizeBytes } : {}),
        ...(source?.asOf ? { lastImport: source.asOf } : {}),
      };
    }),
  );

  return (
    <>
      <PageHead
        title={t("reports")}
        lede={t("reportsIntro")}
        actions={defaultTeam ? <NewReportButton defaultTeam={defaultTeam} /> : undefined}
      />

      <ReportBrowser
        reports={reports}
        cubes={cubes}
        folders={folders.filter((f) => folderOpenFor(user, f)).map((f) => ({ id: f.id, cube: f.cube, name: f.name, roles: f.roles }))}
        canEdit={!!defaultTeam}
        defaultTeam={defaultTeam}
      />

      {defaultTeam && <ReportChat mode="create" />}
    </>
  );
}
