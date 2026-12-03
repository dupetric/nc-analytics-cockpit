"use client";

import { usePathname } from "next/navigation";
import { Nav } from "./Nav";

/** The pages with the top bar: the start page and the three Analyze areas. */
function hasTopBar(pathname: string): boolean {
  if (pathname === "/") return true;
  return ["/data", "/reports", "/dashboards"].some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

/**
 * The page frame with the top bar, mounted ONCE in the root layout. Switching
 * between Home and the Analyze areas only swaps the content under the bar: the
 * bar itself is never remounted, so the highlight bubble glides from entry to
 * entry instead of being rebuilt with the page. Pages without the bar
 * (settings, login, previews, …) get their content unchanged.
 */
export function AppFrame({ brandName, brandLogo, children }: { brandName?: string; brandLogo?: string; children: React.ReactNode }) {
  const pathname = usePathname();
  if (!hasTopBar(pathname)) return <>{children}</>;
  return (
    <div className="app">
      <Nav brandName={brandName} brandLogo={brandLogo} />
      {children}
    </div>
  );
}
