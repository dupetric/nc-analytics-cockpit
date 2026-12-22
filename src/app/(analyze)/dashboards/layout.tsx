import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import { loadBrand } from "@/lib/brand";
import "../reports/reports.css";
import "../data/data.css";
import "./dashboards.css";

export async function generateMetadata(): Promise<Metadata> {
  const [brand, t] = await Promise.all([loadBrand(), getTranslations("workspace")]);
  return { title: `${t("dashboards")} · ${brand.name}`, description: t("dashboardsIntro") };
}

/** Analyze → Dashboards: saved reports arranged on one page. */
export default function DashboardsLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
