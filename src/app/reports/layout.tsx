import type { Metadata } from "next";
import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { loadBrand } from "@/lib/brand";
import "./reports.css";

export async function generateMetadata(): Promise<Metadata> {
  const brand = await loadBrand();
  return {
    title: `Reports · ${brand.name}`,
    description: "Selbst erstellte MDX-Reports mit Kennzahlen, Charts und Tabellen",
  };
}

/** Shared shell for the report list and single reports (same layout rules as the dashboard). */
export default async function ReportsLayout({ children }: { children: React.ReactNode }) {
  const brand = await loadBrand();
  const t = await getTranslations("nav");
  return (
    <div className="app">
      <nav className="side" aria-label="Bereiche">
        <div className="brand">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={brand.logo} alt="" />
          <div>
            <b>{brand.name}</b>
            <small>Reports</small>
          </div>
        </div>
        <div className="navlinks">
          <Link href="/">{t("sections.lage")}</Link>
          <Link href="/reports" data-active="true" aria-current="location">
            {t("reports")}
          </Link>
        </div>
        <div className="navfoot">
          <form method="post" action="/api/auth/logout">
            <button className="linkbtn" type="submit">
              {t("logout")}
            </button>
          </form>
        </div>
      </nav>
      <main>{children}</main>
    </div>
  );
}
