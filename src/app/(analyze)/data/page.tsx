import Link from "next/link";
import { redirect } from "next/navigation";
import { getFormatter, getTranslations } from "next-intl/server";
import { PageHead } from "@/components/PageHead";
import { SourceFiles, type SourceFileRow } from "@/components/data/SourceFiles";
import { SyncHistoryPanel } from "@/components/data/SyncHistoryPanel";
import { SourceIcon } from "@/components/settings/SourceIcon";
import { SourcesSection } from "@/components/settings/SourcesSection";
import { getUser } from "@/lib/auth";
import { checkClickHouseHealth } from "@/lib/cube/clickhouse-store";
import { listDefinitions, listSourceTables } from "@/lib/cube/definition-store";
import { isAdmin } from "@/lib/roles";

export const dynamic = "force-dynamic";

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
export default async function SourceDataPage({ searchParams }: { searchParams: Promise<{ tab?: string; created?: string; saved?: string }> }) {
  const user = await getUser();
  if (!user) redirect("/api/auth/login");

  const query = await searchParams;
  const tab = query.tab === "files" ? "files" : "applications";
  // set by the source settings page after saving (a source key, looked up in the list)
  const notice = query.created ? { kind: "created" as const, key: query.created } : query.saved ? { kind: "saved" as const, key: query.saved } : undefined;
  const admin = isAdmin(user.role);
  const [defs, tables, chHealth, t, f] = await Promise.all([
    listDefinitions(),
    listSourceTables(),
    checkClickHouseHealth(),
    getTranslations("workspace"),
    getFormatter(),
  ]);
  const stamp = (iso: string) => f.dateTime(new Date(iso), { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/Berlin" });

  // uploaded files only; tables loaded from an API belong to their source application
  const files: SourceFileRow[] = tables.flatMap((t) => {
    if (t.kind !== "csv") return [];
    const cube = defs.find((d) => d.source === t.id);
    return {
      id: t.id,
      name: t.label,
      cubeId: cube?.id,
      cubeLabel: cube?.label,
      rows: t.rowCount,
      columns: t.columns.length,
      importedAt: stamp(t.asOf),
      importedBy: t.uploadedBy,
    };
  });
  const sample = tables.find((t) => t.kind === "sample");

  return (
    <>
      <PageHead
        title={t("sources")}
        lede={t("sourcesIntro")}
        actions={
          <div className="engine-state">
            <span>{t("engine")}</span>
            <span
              className={`pill-tag${!chHealth.configured ? "" : chHealth.reachable ? " good" : " bad"}`}
              title={admin && chHealth.configured ? (chHealth.reachable ? chHealth.database : chHealth.error) : undefined}
            >
              {t(!chHealth.configured ? "inMemory" : chHealth.reachable ? "connected" : "offline")}
            </span>
          </div>
        }
      />
      <nav className="tabs" aria-label={t("sources")}>
        <Link aria-current={tab === "applications" ? "page" : undefined} href="/data">{t("connections")}</Link>
        <Link aria-current={tab === "files" ? "page" : undefined} href="/data?tab=files">{t("files")}</Link>
      </nav>

      {tab === "applications" ? (
        <>
          {!admin ? (
            <div className="card">
              <p className="empty">{t("adminSources")}</p>
            </div>
          ) : (
            <>
              <SourcesSection notice={notice} />
              <SyncHistoryPanel />
            </>
          )}

          {sample && (
            <section className="report-section">
              <div className="section-head">
                <h2>
                  {t("sampleSources")} <span className="count">1</span>
                </h2>
              </div>
              {/* same columns as the source applications; sample data has no import and no actions */}
              <div className="table-card">
                <div className="tablewrap">
                  <table className="admin-table sd-sources">
                    <thead>
                      <tr>
                        <th>{t("source")}</th>
                        <th>{t("selection")}</th>
                        <th>{t("created")}</th>
                        <th>Cube</th>
                        <th>Status</th>
                        <th aria-hidden="true" />
                      </tr>
                    </thead>
                    <tbody>
                      <tr>
                        <td>
                          <span className="sd-app">
                            <span className="sd-app-icon">
                              <SourceIcon kind="excel" />
                            </span>
                            <span className="sd-app-text">
                              <b className="sd-name">{sample.label}</b>
                            </span>
                          </span>
                        </td>
                        <td className="sd-sample-desc" data-label={t("selection")}>{sample.description}</td>
                        <td data-label={t("created")}>–</td>
                        <td data-label="Cube">
                          <span className="sd-cube-list">
                            {defs
                              .filter((d) => d.source === sample.id)
                              .map((d) => (
                                <Link key={d.id} href={`/data/${d.id}`} title={t("openMapping")}>
                                  {d.label}
                                </Link>
                              ))}
                          </span>
                        </td>
                        <td data-label="Status">
                          <span className="sd-status">
                            <span className="pill-tag">{t("sample")}</span>
                            <span className="sd-status-meta">
                              {t("rowsAsOf", { n: f.number(sample.rowCount), date: stamp(sample.asOf) })}
                            </span>
                          </span>
                        </td>
                        <td className="sd-empty-cell" />
                      </tr>
                    </tbody>
                  </table>
                </div>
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
