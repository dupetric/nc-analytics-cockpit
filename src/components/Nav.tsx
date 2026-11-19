"use client";

import { useEffect, useRef, useState } from "react";
import { pillStyle, useSlidingPill } from "./motion";

const SECTIONS = [
  { id: "lage", label: "Überblick" },
  { id: "handlung", label: "Handlungsbedarf" },
  { id: "fluss", label: "Ticketfluss" },
  { id: "team", label: "Teamstatistik" },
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

export function Nav({ isAdmin = false }: { isAdmin?: boolean }) {
  const [active, setActive] = useState("lage");
  const navRef = useRef<HTMLElement>(null);
  const linksRef = useRef<HTMLDivElement>(null);
  // While a menu click scrolls the page, keep the clicked entry highlighted
  // instead of flickering through every section on the way.
  const locked = useRef<string | null>(null);
  const pill = useSlidingPill(linksRef, active);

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
        <img src="/netcup-logo.png" alt="netcup" />
        <div>
          <b>netcup Analytics</b>
          <small>Cockpit</small>
        </div>
      </div>
      <div className="navlinks" ref={linksRef}>
        {pill && <span className="pill" aria-hidden="true" style={pillStyle(pill)} />}
        {SECTIONS.map((s) => (
          <a
            key={s.id}
            href={`#${s.id}`}
            data-active={active === s.id}
            aria-current={active === s.id ? "location" : undefined}
            onClick={() => go(s.id)}
          >
            {s.label}
          </a>
        ))}
      </div>
      <div className="navfoot">
        {isAdmin && (
          <a className="linkbtn" href="/settings">
            Einstellungen
          </a>
        )}
        <form method="post" action="/api/auth/logout">
          <button className="linkbtn" type="submit">
            Abmelden
          </button>
        </form>
      </div>
    </nav>
  );
}
