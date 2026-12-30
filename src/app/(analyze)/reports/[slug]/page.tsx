import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { getLocale } from "next-intl/server";
import { compileMDX } from "next-mdx-remote/rsc";
import { PageHead } from "@/components/PageHead";
import { PrintButton } from "@/components/report/PrintButton";
import { getUser } from "@/lib/auth";
import { loadBrand } from "@/lib/brand";
import { mdReportComponents } from "@/lib/report/mdx/allowlist";
import { ReportDataProvider } from "@/lib/report/mdx/context";
import { renderMarkdown } from "@/lib/report/markdown";
import { loadViewReport } from "@/lib/report/reader";
import { isTeam } from "@/lib/teams";
import { loadSnapshot } from "@/lib/report/store";
import { renderReportError } from "@/lib/report/editor/validate";
import { resolveReportCubes } from "@/lib/cube/resolve";
import { canSeePerPersonIn } from "@/lib/roles";

export const dynamic = "force-dynamic";

const BERLIN = new Intl.DateTimeFormat("de-DE", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/Berlin" });

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const user = await getUser();
  const { slug } = await params;
  const [report, brand] = await Promise.all([user ? loadViewReport(user, slug) : Promise.resolve(null), loadBrand()]);
  return {
    title: report ? `${report.meta.title} · ${brand.name}` : `Report · ${brand.name}`,
  };
}

export default async function ReportPage({ params }: { params: Promise<{ slug: string }> }) {
  const user = await getUser();
  if (!user) redirect("/api/auth/login");

  const [{ slug }, locale] = await Promise.all([params, getLocale()]);
  const report = await loadViewReport(user, slug);
  if (!report) notFound();
  const briefLocale = locale === "en" ? "en" : "de";
  const briefHref = `/api/reports/${encodeURIComponent(report.meta.slug)}/brief?download=1&locale=${briefLocale}`;

  const validationError = await renderReportError(report.content);
  const [fullSnapshot, cubeResults] = await Promise.all([
    isTeam(report.meta.team) ? loadSnapshot(report.meta.team) : Promise.resolve(null),
    resolveReportCubes(user, report.content),
  ]);
  // Per-person rows never leave the server for viewers without the per-person right
  const snapshot = fullSnapshot && !canSeePerPersonIn(user, [report.meta.team]) ? { ...fullSnapshot, members: [] } : fullSnapshot;
  let content: React.ReactNode = null;
  if (!validationError) {
    const compiled = await compileMDX({
      source: report.content,
      components: mdReportComponents,
    });
    content = compiled.content;
  }

  const sourceLine =
    report.meta.source === "editor"
      ? `Editor-Report${report.meta.ownerName ? ` · erstellt von ${report.meta.ownerName}` : ""}`
      : "Gepflegter MDX-Report";

  return (
    <>
      <PageHead
        className="print-hide"
        back={{ href: "/reports", label: "Alle Reports" }}
        title={report.meta.title}
        // eazyBI style: the description is Markdown, rendered safe
        lede={report.meta.description ? <div className="report-desc">{renderMarkdown(report.meta.description)}</div> : undefined}
        actions={
          <>
            {report.meta.editable && (
              <Link className="btn" href={`/reports/editor/${report.meta.slug}`}>
                {briefLocale === "en" ? "Edit" : "Bearbeiten"}
              </Link>
            )}
            <a
              className="btn"
              href={briefHref}
              download
              title={
                briefLocale === "en"
                  ? "Download standalone branded HTML Executive Brief"
                  : "Eigenständiges Executive-Briefing im Marken-Design herunterladen (HTML)"
              }
            >
              Executive Brief
            </a>
            <PrintButton label={briefLocale === "en" ? "Print / PDF" : "Als PDF drucken"} />
          </>
        }
      />

      <p className="crumbs print-hide">{sourceLine}</p>

      {validationError ? (
        <div className="card preview-error print-hide">
          <h3>Report lässt sich aktuell nicht darstellen</h3>
          <p className="empty">{validationError}</p>
        </div>
      ) : (
        <div className="mdx">
          <ReportDataProvider team={isTeam(report.meta.team) ? report.meta.team : "basic"} snapshot={snapshot} cubeResults={cubeResults} report={{ title: report.meta.title, description: report.meta.description }}>
            {content}
          </ReportDataProvider>
        </div>
      )}

      {snapshot && (
        <p className="report-asof print-hide">
          Datenstand {BERLIN.format(new Date(snapshot.dataAsOf))} · erstellt {BERLIN.format(new Date(snapshot.generatedAt))}
          {snapshot.source === "mock" ? " · Beispieldaten" : ""}
        </p>
      )}
    </>
  );
}
