import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import { loadBrand } from "@/lib/brand";
import "../reports/reports.css";
import "./data.css";

export async function generateMetadata(): Promise<Metadata> {
  const [brand, t] = await Promise.all([loadBrand(), getTranslations("workspace")]);
  return { title: `${t("sources")} · ${brand.name}`, description: t("sourcesIntro") };
}

/** Analyze → Source Data: sources, cubes and their column mappings. */
export default function DataLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
