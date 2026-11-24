import { SideNav, type AnalyzeArea } from "@/components/SideNav";
import { loadBrand } from "@/lib/brand";

/** Page frame of the Analyze areas: the shared side menu next to the content. */
export async function AppShell({ active, children }: { active: AnalyzeArea; children: React.ReactNode }) {
  const brand = await loadBrand();
  return (
    <div className="app">
      <SideNav brandName={brand.name} brandLogo={brand.logo} active={active} />
      <main>{children}</main>
    </div>
  );
}
