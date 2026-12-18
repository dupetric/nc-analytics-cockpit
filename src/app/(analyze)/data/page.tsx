import Link from "next/link";
import { redirect } from "next/navigation";
import { PageHead } from "@/components/PageHead";
import { SourceFiles, type SourceFileRow } from "@/components/data/SourceFiles";
import { SyncHistoryPanel } from "@/components/data/SyncHistoryPanel";
import { fmt } from "@/components/format";
import { SourceIcon } from "@/components/settings/SourceIcon";
import { SourcesSection } from "@/components/settings/SourcesSection";
import { getUser } from "@/lib/auth";
import { checkClickHouseHealth } from "@/lib/cube/clickhouse-store";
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
export default async function SourceDataPage({ searchParams }: { searchParams: Promise<{ tab?: string; created?: string; saved?: string }> }) {
  const user = await getUser();
  if (!user) redirect("/api/auth/login");

  const query = await searchParams;
  const tab = query.tab === "files" ? "files" : "applications";
  // set by the source settings page after saving (a source key, looked up in the list)
  const notice = query.created ? { kind: "created" as const, key: query.created } : query.saved ? { kind: "saved" as const, key: query.saved } : undefined;
  const admin = isAdmin(user.role);
  const [defs, tables, chHealth] = await Promise.all([
    listDefinitions(),
    listSourceTables(),
    checkClickHouseHealth(),
  ]);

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
      importedAt: WHEN.format(new Date(t.asOf)),
      importedBy: t.uploadedBy,
    };
  });
  const sample = tables.find((t) => t.kind === "sample");

  return (
    <>
      <PageHead title="Source Data" />

      <div className="notice-text" role="status" style={{ marginBottom: 16 }}>
        <div className="test-fields">
          <svg
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            style={{ flex: "none" }}
          >
            <circle cx="12" cy="12" r="10" />
            <path d="M12 16v-4" />
            <path d="M12 8h.01" />
          </svg>
          <span
            className={`pill-tag ${
              chHealth.configured ? (chHealth.reachable ? "good" : "bad") : "warn"
            }`}
            title={
              chHealth.configured
                ? chHealth.reachable
                  ? `Alle Auswertungen laufen über ClickHouse (${chHealth.database}).`
                  : `ClickHouse nicht erreichbar (${chHealth.error}).`
                : "Keine ClickHouse-URL konfiguriert – In-Memory-Fallback aktiv."
            }
          >
            {chHealth.configured
              ? chHealth.reachable
                ? `ClickHouse aktiv (${chHealth.database})`
                : "ClickHouse offline"
              : "In-Memory"}
          </span>
        </div>
      </div>

      <div className="tabs" role="tablist" aria-label="Source Data">
        <Link role="tab" aria-selected={tab === "applications"} href="/data">
          Source applications
        </Link>
        <Link role="tab" aria-selected={tab === "files"} href="/data?tab=files">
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
              <SourcesSection notice={notice} />
              <SyncHistoryPanel />
            </>
          )}

          {sample && (
            <section className="report-section">
              <div className="section-head">
                <h2>
                  Mitgelieferte Beispieldaten <span className="count">1</span>
                </h2>
              </div>
              {/* same columns as the source applications; sample data has no import and no actions */}
              <div className="table-card">
                <div className="tablewrap">
                  <table className="admin-table sd-sources">
                    <thead>
                      <tr>
                        <th>Application</th>
                        <th>Source Selection</th>
                        <th>Created</th>
                        <th>Cube</th>
                        <th>Status</th>
                        <th aria-hidden="true" />
                      </tr>
                    </thead>
                    <tbody>
                      <tr>
                        <td data-label="Application">
                          <span className="sd-app">
                            <span className="sd-app-icon">
                              <SourceIcon kind="excel" />
                            </span>
                            <span className="sd-app-text">
                              <b className="sd-name">{sample.label}</b>
                            </span>
                          </span>
                        </td>
                        <td className="sd-sample-desc" data-label="Source Selection">{sample.description}</td>
                        <td data-label="Created">–</td>
                        <td data-label="Cube">
                          <span className="sd-cube-list">
                            {defs
                              .filter((d) => d.source === sample.id)
                              .map((d) => (
                                <Link key={d.id} href={`/data/${d.id}`} title="Zuordnung der Spalten ansehen">
                                  {d.label}
                                </Link>
                              ))}
                          </span>
                        </td>
                        <td data-label="Status">
                          <span className="sd-status">
                            <span className="pill-tag">Beispieldaten</span>
                            <span className="sd-status-meta">
                              {fmt(sample.rowCount)} Zeilen, {WHEN.format(new Date(sample.asOf))}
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
