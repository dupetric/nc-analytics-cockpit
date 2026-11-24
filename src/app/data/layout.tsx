import type { Metadata } from "next";
import { AppShell } from "@/components/AppShell";
import { loadBrand } from "@/lib/brand";
import "../reports/reports.css";
import "./data.css";

export async function generateMetadata(): Promise<Metadata> {
  const brand = await loadBrand();
  return { title: `Source Data · ${brand.name}`, description: "Quellen, Cubes und die Zuordnung der Spalten" };
}

/** Analyze → Source Data: sources, cubes and their column mappings. */
export default function DataLayout({ children }: { children: React.ReactNode }) {
  return <AppShell active="sourceData">{children}</AppShell>;
}
