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
    const update = () => document.documentElement.style.setProperty("--nav-h", `${Math.ceil(nav.getBoundingClientRect().height)}px`);
    update();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(update);
    ro.observe(nav);
    return () => ro.disconnect();
  }, []);

  return <SideNav ref={navRef} brandName={brandName} brandLogo={brandLogo} navLoading={navLoading} />;
}
