"use client";

import { useLayoutEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { THEME_KEY, type Theme } from "@/lib/theme";
import { prefersReducedMotion } from "./motion";

function currentTheme(): Theme {
  return document.documentElement.dataset.theme === "light" ? "light" : "dark";
}

/** Shared timer for the fallback `.theme-anim` cross-fade so rapid clicks or menu close never cut it short. */
let themeAnimTimer: number | null = null;

type ViewTransitionDoc = Document & {
  startViewTransition?: (update: () => void) => { finished: Promise<void> };
};

const OPTIONS: { id: Theme; labelKey: "lightMode" | "darkMode"; icon: React.ReactNode }[] = [
  {
    id: "light",
    labelKey: "lightMode",
    icon: (
      <svg viewBox="0 0 24 24" aria-hidden="true" className="tt-icon tt-sun">
        <circle className="tt-sun-core" cx="12" cy="12" r="4" />
        <g className="tt-sun-rays">
          {[0, 45, 90, 135, 180, 225, 270, 315].map((a) => (
            <line key={a} x1="12" y1="2.4" x2="12" y2="4.6" transform={`rotate(${a} 12 12)`} />
          ))}
        </g>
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
 * Light/dark switch inside the user menu: two equal halves with a pure-CSS
 * GPU-translated thumb (`.tt-thumb`) and calm sun/moon transitions tuned to the
 * shared `--dur-move` / `--ease-move` motion tokens.
 */
export function ThemeToggle() {
  const t = useTranslations("nav");
  // Resolved before first paint via useLayoutEffect so opening the user menu
  // shows the active side immediately without a spurious slide or icon turn.
  const [theme, setTheme] = useState<Theme | null>(null);
  const [animated, setAnimated] = useState(false);

  useLayoutEffect(() => {
    setTheme(currentTheme());
  }, []);

  function choose(next: Theme) {
    if (next === currentTheme()) return;
    const root = document.documentElement;
    // Cross-fade the page colors while switching (compositor View Transition, surface-only fallback)
    if (!prefersReducedMotion()) {
      setAnimated(true);
      const doc = document as ViewTransitionDoc;
      if (typeof doc.startViewTransition === "function") {
        const vt = doc.startViewTransition(() => {
          root.dataset.theme = next;
        });
        void vt.finished.catch(() => undefined);
      } else {
        root.classList.add("theme-anim");
        if (themeAnimTimer !== null) window.clearTimeout(themeAnimTimer);
        themeAnimTimer = window.setTimeout(() => {
          root.classList.remove("theme-anim");
          themeAnimTimer = null;
        }, 380);
        root.dataset.theme = next;
      }
    } else {
      root.dataset.theme = next;
    }
    setTheme(next);
    try {
      localStorage.setItem(THEME_KEY, next);
    } catch {
      // private mode or blocked storage: the choice just isn't remembered
    }
  }

  return (
    <div
      className="seg theme-toggle"
      role="group"
      aria-label={t("appearance")}
      data-value={theme ?? undefined}
      data-animated={animated || undefined}
    >
      <span className="tt-thumb" aria-hidden="true" />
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
