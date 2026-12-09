"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { THEME_KEY, type Theme } from "@/lib/theme";
import { pillStyle, prefersReducedMotion, useSlidingPill } from "./motion";

function currentTheme(): Theme {
  return document.documentElement.dataset.theme === "light" ? "light" : "dark";
}

const OPTIONS: { id: Theme; labelKey: "lightMode" | "darkMode"; icon: React.ReactNode }[] = [
  {
    id: "light",
    labelKey: "lightMode",
    icon: (
      <svg viewBox="0 0 24 24" aria-hidden="true" className="tt-icon tt-sun">
        <circle cx="12" cy="12" r="4.2" />
        {[0, 45, 90, 135, 180, 225, 270, 315].map((a) => (
          <line key={a} x1="12" y1="2.6" x2="12" y2="4.8" transform={`rotate(${a} 12 12)`} />
        ))}
      </svg>
    ),
  },
  {
    id: "dark",
    labelKey: "darkMode",
    icon: (
      <svg viewBox="0 0 24 24" aria-hidden="true" className="tt-icon tt-moon">
        <path d="M20 14.2A8.2 8.2 0 0 1 9.8 4a8.2 8.2 0 1 0 10.2 10.2Z" />
      </svg>
    ),
  },
];

/**
 * Light/dark switch, built like the time-range switch: a segmented control
 * with a sliding highlight. The active icon turns in briefly when it is selected.
 */
export function ThemeToggle() {
  const t = useTranslations("nav");
  // null until mounted: the stored theme is only known in the browser, and starting
  // with "dark" would make the highlight slide over on every page load in light mode
  const [theme, setTheme] = useState<Theme | null>(null);
  const segRef = useRef<HTMLDivElement>(null);
  const pill = useSlidingPill(segRef, theme);

  useEffect(() => setTheme(currentTheme()), []);

  function choose(next: Theme) {
    if (next === currentTheme()) return;
    const root = document.documentElement;
    // Cross-fade the page colors while switching
    if (!prefersReducedMotion()) {
      root.classList.add("theme-anim");
      window.setTimeout(() => root.classList.remove("theme-anim"), 650);
    }
    root.dataset.theme = next;
    setTheme(next);
    try {
      localStorage.setItem(THEME_KEY, next);
    } catch {
      // private mode or blocked storage: the choice just isn't remembered
    }
  }

  return (
    <div className="seg theme-toggle" role="group" aria-label={t("appearance")} ref={segRef}>
      {pill && <span className="pill" aria-hidden="true" style={pillStyle(pill)} />}
      {OPTIONS.map((o) => {
        const label = t(o.labelKey);
        return (
          <button
            key={o.id}
            type="button"
            data-active={theme === o.id}
            aria-pressed={theme === o.id}
            aria-label={label}
            title={label}
            onClick={() => choose(o.id)}
          >
            {o.icon}
          </button>
        );
      })}
    </div>
  );
}
