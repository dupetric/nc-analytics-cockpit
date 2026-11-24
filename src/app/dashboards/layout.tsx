import type { Metadata } from "next";
import { AppShell } from "@/components/AppShell";
import { loadBrand } from "@/lib/brand";
import "../reports/reports.css";
import "../data/data.css";
import "./dashboards.css";

export async function generateMetadata(): Promise<Metadata> {
  const brand = await loadBrand();
  return { title: `Dashboards · ${brand.name}`, description: "Gespeicherte Reports auf einer Seite" };
}

/** Analyze → Dashboards: saved reports arranged on one page. */
export default function DashboardsLayout({ children }: { children: React.ReactNode }) {
  return <AppShell active="dashboards">{children}</AppShell>;
}
