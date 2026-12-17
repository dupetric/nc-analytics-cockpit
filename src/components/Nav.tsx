"use client";

import { useEffect, useRef } from "react";
import { SideNav } from "./SideNav";

/**
 * The menu of the start page: the shared SideNav with "Home" active. It also
 * keeps `--nav-h` up to date (the sticky bar can wrap to a varying height), so
 * anchor jumps on the page clear the bar (`scroll-padding-top` in globals.css).
 */
export function Nav({
  brandName = "Analytics Cockpit",
  brandLogo = "/logo.svg",
  navLoading = false,
}: {
  brandName?: string;
  brandLogo?: string;
  navLoading?: boolean;
}) {
  const navRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    let last = -1;
    const update = () => {
      const h = Math.ceil(nav.getBoundingClientRect().height);
      if (h === last) return;
      last = h;
      document.documentElement.style.setProperty("--nav-h", `${h}px`);
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    let raf = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(update);
    });
    ro.observe(nav);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, []);

  return <SideNav ref={navRef} brandName={brandName} brandLogo={brandLogo} navLoading={navLoading} />;
}
