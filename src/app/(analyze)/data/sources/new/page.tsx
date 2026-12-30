import Link from "next/link";
import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { PageHead } from "@/components/PageHead";
import { SourceIcon } from "@/components/settings/SourceIcon";
import { SourceSettings } from "@/components/settings/SourceSettings";
import { getUser } from "@/lib/auth";
import { cubePickerOptions } from "@/lib/cube/source-links";
import { isAdmin } from "@/lib/roles";
import { isCubeFeedableSourceKind, SOURCE_KINDS, SOURCE_TABS, type SourceKind, type SourceTab } from "@/lib/source-types";

export const dynamic = "force-dynamic";

const CONNECTOR_GROUPS: {
  key: "integrations" | "files";
  titleKey: "wizard.groupIntegrations" | "wizard.groupFiles";
  kinds: readonly SourceKind[];
}[] = [
  { key: "integrations", titleKey: "wizard.groupIntegrations", kinds: ["api", "mcp", "jira", "db", "tidi"] },
  { key: "files", titleKey: "wizard.groupFiles", kinds: ["excel", "csv"] },
];

const KIND_TONE: Record<SourceKind, string> = {
  api: "brand",
  mcp: "accent",
  jira: "brand",
  db: "accent",
  tidi: "warn",
  excel: "good",
  csv: "neutral",
  sql: "accent",
};

/**
 * New source application (admin only), like "Add new source application" in
 * eazyBI: first the connector catalog, then the same settings page that edits a saved source.
 */
export default async function NewSourcePage({ searchParams }: { searchParams: Promise<{ kind?: string; tab?: string }> }) {
  const user = await getUser();
  if (!user) redirect("/api/auth/login");
  if (!isAdmin(user.role)) redirect("/data");

  const t = await getTranslations("settings.sources");
  const params = await searchParams;
  const kind = (SOURCE_KINDS as readonly string[]).includes(params.kind ?? "") ? (params.kind as SourceKind) : null;
  const back = { href: "/data", label: "Source Data" };

  if (!kind) {
    return (
      <div className="src-catalog-wrap">
        <div className="src-catalog-nav">
          <Link className="back-link" href={back.href}>
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="m15 18-6-6 6-6" />
            </svg>
            {back.label}
          </Link>
        </div>

        <div className="src-catalog">
          <header className="src-catalog-hero">
            <h1>{t("wizard.typeTitle")}</h1>
            <p>{t("wizard.typeHint")}</p>
          </header>

          {CONNECTOR_GROUPS.map((group) => (
            <section key={group.key} className="src-catalog-group">
              <div className="src-catalog-group-head">
                <span className="src-catalog-rule" aria-hidden="true" />
                <h2>
                  {t(group.titleKey)}
                  <span className="count">{group.kinds.length}</span>
                </h2>
                <span className="src-catalog-rule" aria-hidden="true" />
              </div>
              <div className="src-catalog-grid">
                {group.kinds.map((k) => (
                  <Link
                    key={k}
                    className={`src-catalog-card tone-${KIND_TONE[k]}`}
                    href={`/data/sources/new?kind=${k}`}
                  >
                    <span className="src-catalog-icon">
                      <SourceIcon kind={k} className="source-icon" />
                    </span>
                    <strong className="src-catalog-name">
                      {t.has(`types.${k}`) ? t(`types.${k}`) : k === "db" ? "SQL-Datenbank" : k}
                    </strong>
                  </Link>
                ))}
              </div>
            </section>
          ))}

          <div className="src-catalog-extras">
            <div className="src-catalog-upload">
              <div className="src-catalog-upload-lead">
                <span className="src-catalog-upload-icon" aria-hidden="true">
                  <SourceIcon kind="sql" className="source-icon" />
                </span>
                <div className="src-catalog-upload-text">
                  <strong>{t("wizard.sqlDatasetTitle")}</strong>
                  <span>{t("wizard.sqlDatasetHint")}</span>
                </div>
              </div>
              <Link className="btn src-catalog-upload-btn" href="/data/sources/new?kind=sql">
                {t("wizard.sqlDatasetAction")}
              </Link>
            </div>

            <div className="src-catalog-upload">
              <div className="src-catalog-upload-lead">
                <span className="src-catalog-upload-icon" aria-hidden="true">
                  <svg
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    className="src-icon-default"
                  >
                    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                    <polyline points="17 8 12 3 7 8" />
                    <line x1="12" y1="3" x2="12" y2="15" />
                  </svg>
                  <svg
                    viewBox="0 0 88 88"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="4.4"
                    strokeMiterlimit="10"
                    strokeLinecap="butt"
                    className="src-icon-anexia"
                  >
                    <g transform="translate(0 75.58) scale(1 -1)">
                      <path d="M44 22.1189V61.586H48.5442L67.5915 45.5447" />
                      <path d="M43.9997 13.9978V61.586H39.4555L20.4082 45.5447" />
                    </g>
                    <path d="M20.4082 74.0022H67.5912" />
                  </svg>
                </span>
                <div className="src-catalog-upload-text">
                  <strong>{t("wizard.directUploadTitle")}</strong>
                  <span>{t("wizard.directUploadHint")}</span>
                </div>
              </div>
              <Link className="btn primary src-catalog-upload-btn" href="/data/new">
                {t("wizard.directUploadAction")}
                <svg
                  viewBox="0 0 88 88"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="7.4"
                  strokeMiterlimit="10"
                  strokeLinecap="butt"
                  className="src-upload-arrow src-icon-anexia"
                  aria-hidden="true"
                >
                  <path d="M67.9059 68.2064L67.9059 28.1543L63.8759 23.9742L59.8451 19.7937L21.005 19.7937M63.8759 23.9742L20.0957 66.185" />
                </svg>
              </Link>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const tab = (SOURCE_TABS as readonly string[]).includes(params.tab ?? "") ? (params.tab as SourceTab) : undefined;
  return (
    <>
      <PageHead back={back} title={t("wizard.titleCreate")} />
      <SourceSettings kind={kind} cubes={isCubeFeedableSourceKind(kind) ? await cubePickerOptions() : []} initialTab={tab} />
    </>
  );
}
