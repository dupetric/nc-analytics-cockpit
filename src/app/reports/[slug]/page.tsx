import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { compileMDX } from "next-mdx-remote/rsc";
import { ThemeToggle } from "@/components/ThemeToggle";
import { getUser } from "@/lib/auth";
import { loadBrand } from "@/lib/brand";
import { mdReportComponents } from "@/lib/report/mdx/allowlist";
import { ReportDataProvider } from "@/lib/report/mdx/context";
import { loadReport } from "@/lib/report/mdx/load";
import { loadSnapshot } from "@/lib/report/store";
import { TEAM_LABEL } from "@/lib/teams";

export const dynamic = "force-dynamic";

const BERLIN = new Intl.DateTimeFormat("de-DE", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/Berlin" });

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const { slug } = await params;
  const [report, brand] = await Promise.all([loadReport(slug), loadBrand()]);
  return {
    title: report ? `${report.meta.title} · ${brand.name}` : `Report · ${brand.name}`,
  };
}

export default async function ReportPage({ params }: { params: Promise<{ slug: string }> }) {
  const user = await getUser();
  if (!user) redirect("/api/auth/login");

  const { slug } = await params;
  const report = await loadReport(slug);
  if (!report) notFound();

  const snapshot = await loadSnapshot(report.meta.team);
  const { content } = await compileMDX({
    source: report.content,
    components: mdReportComponents,
  });

  return (
    <>
      <header className="top reports-head">
        <h1>
          {report.meta.title}
          <small>{report.meta.description ?? report.meta.title}</small>
        </h1>
        <div className="filters">
          <ThemeToggle />
        </div>
      </header>

      <p className="crumbs">
        <Link href="/reports">Alle Reports</Link> · {TEAM_LABEL[report.meta.team]}
      </p>

      <div className="mdx">
        <ReportDataProvider team={report.meta.team} snapshot={snapshot}>
          {content}
        </ReportDataProvider>
      </div>

      {snapshot && (
        <p className="report-asof">
          Datenstand {BERLIN.format(new Date(snapshot.dataAsOf))} · erstellt {BERLIN.format(new Date(snapshot.generatedAt))}
          {snapshot.source === "mock" ? " · Beispieldaten" : ""}
        </p>
      )}
    </>
  );
}
