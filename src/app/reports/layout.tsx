import type { Metadata } from "next";
import { AppShell } from "@/components/AppShell";
import { loadBrand } from "@/lib/brand";
import "./reports.css";

export async function generateMetadata(): Promise<Metadata> {
  const brand = await loadBrand();
  return { title: `Reports · ${brand.name}`, description: "Auswertungen auf den Cubes: erstellen, speichern, veröffentlichen" };
}

/** Analyze → Reports: analyses built on a cube. */
export default function ReportsLayout({ children }: { children: React.ReactNode }) {
  return <AppShell active="reports">{children}</AppShell>;
}
