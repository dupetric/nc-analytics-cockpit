import type { Metadata } from "next";
import { SideNav } from "@/components/SideNav";
import { loadBrand } from "@/lib/brand";
import "./reports.css";

export async function generateMetadata(): Promise<Metadata> {
  const brand = await loadBrand();
  return {
    title: `Reports · ${brand.name}`,
    description: "Selbst erstellte MDX-Reports mit Kennzahlen, Charts und Tabellen",
  };
}

/**
 * Shared shell for the report list and single reports – the SAME side menu as
 * the dashboard (SideNav), only the items link to pages instead of in-page
 * sections. The reports area is always in the "Reports" section (active).
 */
export default async function ReportsLayout({ children }: { children: React.ReactNode }) {
  const brand = await loadBrand();
  return (
    <div className="app">
      <SideNav
        brandName={brand.name}
        brandSub={brand.sub}
        brandLogo={brand.logo}
        items={[
          { id: "lage", href: "/" },
          { id: "handlung", href: "/#handlung" },
          { id: "fluss", href: "/#fluss" },
          { id: "team", href: "/#team" },
          { id: "reports", href: "/reports", active: true, navto: true },
        ]}
      />
      <main>{children}</main>
    </div>
  );
}
