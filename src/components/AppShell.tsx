import { SideNav, type AnalyzeArea } from "@/components/SideNav";
import { loadBrand } from "@/lib/brand";

/**
 * Page frame of the Analyze areas: the shared side menu next to the content.
 * `active` may be omitted: the SideNav then derives the highlighted entry from
 * the URL (the route group keeps the shell mounted across all three areas).
 */
export async function AppShell({ active, children }: { active?: AnalyzeArea; children: React.ReactNode }) {
  const brand = await loadBrand();
  return (
    <div className="app">
      <SideNav brandName={brand.name} brandLogo={brand.logo} active={active} />
      <main>{children}</main>
    </div>
  );
}
