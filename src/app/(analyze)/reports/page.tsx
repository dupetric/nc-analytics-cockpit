import { redirect } from "next/navigation";
import { PageHead } from "@/components/PageHead";
import { NewReportButton } from "@/components/report/NewReportButton";
import { ReportBrowser } from "@/components/report/ReportBrowser";
import { ReportChat } from "@/components/report/ReportChat";
import { getUser } from "@/lib/auth";
import { CUBES } from "@/lib/cube/cubes";
import { folderOpenFor, listFolders } from "@/lib/report/folders";
import { listReportsFor } from "@/lib/report/reader";
import { canEditReportsIn } from "@/lib/roles";

export const dynamic = "force-dynamic";

/** Analyze → Reports: all reports the user may see, grouped by cube and folder. */
export default async function ReportsPage() {
  const user = await getUser();
  if (!user) redirect("/api/auth/login");

  // listReportsFor also loads the cubes from "Source Data" into the registry
  const [reports, folders] = await Promise.all([listReportsFor(user), listFolders()]);
  const defaultTeam = user.teams.filter((t) => canEditReportsIn(user, t))[0];
  const cubes = CUBES.map((c) => ({ id: c.id, label: c.label }));

  return (
    <>
      <PageHead
        title="Reports"
        lede="Auswertungen auf den Cubes aus Source Data, nach Cube gruppiert. Ziehe einen Report auf einen Ordner, um ihn einzusortieren."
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
