import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import { loadBrand } from "@/lib/brand";
import "./reports.css";

export async function generateMetadata(): Promise<Metadata> {
  const [brand, t] = await Promise.all([loadBrand(), getTranslations("workspace")]);
  return { title: `${t("reports")} · ${brand.name}`, description: t("reportsIntro") };
}

/** Analyze → Reports: analyses built on a cube. */
export default function ReportsLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
