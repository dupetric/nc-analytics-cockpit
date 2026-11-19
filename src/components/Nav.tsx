"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";
import { LocaleSwitcher } from "./LocaleSwitcher";

const SECTIONS = [
  { id: "lage" },
  { id: "handlung" },
  { id: "fluss" },
  { id: "team" },
];

/** Lets the whole section pop towards the viewer once the menu jump has arrived. */
function flash(target: HTMLElement | null) {
  // The jump target can be the section itself or a card inside it – always animate the section
  const el = target?.closest<HTMLElement>("section.zone") ?? target;
  if (!el) return;
  el.classList.remove("flash");
  void el.offsetWidth; // restart the animation when the same entry is clicked again
  el.classList.add("flash");
  window.setTimeout(() => el.classList.remove("flash"), 900);
}

export function Nav({
  isAdmin = false,
  brandName = "Analytics Cockpit",
  brandSub = "Cockpit",
  brandLogo = "/logo.svg",
}: {
  isAdmin?: boolean;
  brandName?: string;
  brandSub?: string;
  brandLogo?: string;
}) {
  const t = useTranslations("nav");
  const [active, setActive] = useState("lage");
  const navRef = useRef<HTMLElement>(null);
  // While a menu click scrolls the page, keep the clicked entry highlighted
  // instead of flickering through every section on the way.
  const locked = useRef<string | null>(null);

  // Active = last section whose top has scrolled past the reading line (below the mobile top nav);
  // at the very bottom the last section wins even if it is short.
  useEffect(() => {
    const els = SECTIONS.map((s) => document.getElementById(s.id)).filter((e): e is HTMLElement => !!e);
    if (!els.length) return;
    let frame = 0;
    // On phones the nav sits on top and wraps to a varying height – anchor jumps must clear it.
    const topOffset = () => {
      const nav = navRef.current;
      const onTop = !!nav && nav.getBoundingClientRect().width >= document.documentElement.clientWidth - 1;
      const h = onTop ? Math.ceil(nav.getBoundingClientRect().height) : 0;
      document.documentElement.style.setProperty("--nav-h", `${h}px`);
      return h;
    };
    const update = () => {
      frame = 0;
      const offset = topOffset();
      if (locked.current) return;
      const atBottom = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4;
      const passed = els.filter((el) => el.getBoundingClientRect().top <= offset + 100);
      setActive((atBottom ? els[els.length - 1] : (passed[passed.length - 1] ?? els[0])).id);
    };
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    update();
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
      cancelAnimationFrame(frame);
    };
  }, []);

  function go(id: string) {
    locked.current = id;
    setActive(id);
    const target = document.getElementById(id);
    // Will the page actually move? Not if the target is already in place, or if the page
    // cannot scroll that far (everything fits on screen, or the target is near the bottom).
    // Then flash right away instead of waiting for a scroll that never comes.
    const root = document.documentElement;
    const offset = parseFloat(getComputedStyle(root).scrollPaddingTop) || 0;
    const maxScroll = root.scrollHeight - window.innerHeight;
    const wanted = target ? window.scrollY + target.getBoundingClientRect().top - offset : window.scrollY;
    const inPlace = Math.abs(Math.min(Math.max(wanted, 0), maxScroll) - window.scrollY) < 2;

    let timer = 0;
    const release = () => {
      window.clearTimeout(timer);
      window.removeEventListener("scrollend", release);
      locked.current = null;
      flash(target);
    };
    if (inPlace) {
      release();
      return;
    }
    window.addEventListener("scrollend", release);
    timer = window.setTimeout(release, 1200); // no scrollend support
  }

  return (
    <nav className="side" aria-label="Bereiche" ref={navRef}>
      <div className="brand">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={brandLogo} alt="" />
        <div>
          <b>{brandName}</b>
          <small>{brandSub}</small>
        </div>
      </div>
      <div className="nav-group">
        <div className="nav-group-label">{t("group")}</div>
        {SECTIONS.map((s) => (
          <a
            key={s.id}
            className={`nav-item${active === s.id ? " active" : ""}`}
            href={`#${s.id}`}
            aria-current={active === s.id ? "location" : undefined}
            onClick={() => go(s.id)}
          >
            {t(`sections.${s.id}`)}
          </a>
        ))}
        <Link className="nav-item navto" href="/reports">
          {t("reports")}
        </Link>
      </div>
      <div className="navfoot">
        <LocaleSwitcher />
        {isAdmin && (
          <a className="navfoot-item" href="/settings">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="12" cy="12" r="3" />
              <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
            </svg>
            {t("settings")}
          </a>
        )}
        <form className="navfoot-form" method="post" action="/api/auth/logout">
          <button className="navfoot-item" type="submit">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
              <polyline points="16 17 21 12 16 7" />
              <line x1="21" y1="12" x2="9" y2="12" />
            </svg>
            {t("logout")}
          </button>
        </form>
      </div>
    </nav>
  );
}
