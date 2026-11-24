import Link from "next/link";
import { redirect } from "next/navigation";
import { ThemeToggle } from "@/components/ThemeToggle";
import { SourceFiles, type SourceFileRow } from "@/components/data/SourceFiles";
import { fmt } from "@/components/format";
import { SourcesSection } from "@/components/settings/SourcesSection";
import { getUser } from "@/lib/auth";
import { listDefinitions, listSourceTables } from "@/lib/cube/definition-store";
import { isAdmin } from "@/lib/roles";

export const dynamic = "force-dynamic";

const WHEN = new Intl.DateTimeFormat("de-DE", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Europe/Berlin" });

/**
 * Analyze → Source Data, laid out like the eazyBI tab of the same name: the page
 * lists where data comes from, not the cubes.
 *
 * - "Source applications": connected systems (ticket system, API, …). This is the
 *   data source administration that used to live in the settings.
 * - "Source files": uploaded files. Each file feeds one cube; its column mapping
 *   is opened from here.
 *
 * Cubes are a result of the import and are chosen on the Reports page.
 */
export default async function SourceDataPage({ searchParams }: { searchParams: Promise<{ tab?: string }> }) {
  const user = await getUser();
  if (!user) redirect("/api/auth/login");

  const tab = (await searchParams).tab === "files" ? "files" : "applications";
  const admin = isAdmin(user.role);
  const [defs, tables] = await Promise.all([listDefinitions(), listSourceTables()]);

  const files: SourceFileRow[] = tables
    .filter((t) => t.kind === "csv")
    .map((t) => {
      const cube = defs.find((d) => d.source === t.id);
      return {
        id: t.id,
        name: t.label,
        cubeId: cube?.id,
        cubeLabel: cube?.label,
        rows: t.rowCount,
        columns: t.columns.length,
        importedAt: WHEN.format(new Date(t.asOf)),
        importedBy: t.uploadedBy,
      };
    });
  const sample = tables.find((t) => t.kind === "sample");

  return (
    <>
      <header className="top reports-head">
        <h1>
          Source Data
        </h1>
        <div className="filters">
          <ThemeToggle />
        </div>
      </header>

      <div className="sd-tabs" role="tablist" aria-label="Source Data">
        <Link role="tab" aria-selected={tab === "applications"} className={tab === "applications" ? "active" : undefined} href="/data">
          Source applications
        </Link>
        <Link role="tab" aria-selected={tab === "files"} className={tab === "files" ? "active" : undefined} href="/data?tab=files">
          Source files
        </Link>
      </div>

      {tab === "applications" ? (
        <>
          {!admin ? (
            <div className="card">
              <p className="empty">Source applications richten Admins ein.</p>
            </div>
          ) : (
            <>
              <SourcesSection />
            </>
          )}

          {sample && (
            <section className="report-section">
              <h2>Mitgelieferte Beispieldaten</h2>
              <div className="card">
                <div className="tablewrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Name</th>
                        <th>Cubes</th>
                        <th className="n">Zeilen</th>
                        <th>Stand</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr>
                        <td>
                          <b>{sample.label}</b>
                          <div className="dm-muted">{sample.description}</div>
                        </td>
                        <td>
                          {defs
                            .filter((d) => d.source === sample.id)
                            .map((d, i) => (
                              <span key={d.id}>
                                {i > 0 && ", "}
                                <Link className="sd-link" href={`/data/${d.id}`} title="Zuordnung der Spalten ansehen">
                                  {d.label}
                                </Link>
                              </span>
                            ))}
                        </td>
                        <td className="n">{fmt(sample.rowCount)}</td>
                        <td>{WHEN.format(new Date(sample.asOf))}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
                <p className="src-note">Erzeugte Daten zum Ausprobieren. Der Klick auf einen Cube zeigt, wie seine Spalten zugeordnet sind.</p>
              </div>
            </section>
          )}
        </>
      ) : (
        <>
          <SourceFiles files={files} admin={admin} />
        </>
      )}
    </>
  );
}
