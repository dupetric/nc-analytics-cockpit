"use client";

import { LOCALES, LOCALE_COOKIE, LOCALE_LABEL } from "@/i18n/config";

/** Sets the locale cookie and reloads – simple, no URL prefix (client-side). */
export function LocaleSwitcher({ className, style }: { className?: string; style?: React.CSSProperties }) {
  const current = (typeof document !== "undefined" &&
    document.cookie.split("; ").find((c) => c.startsWith(`${LOCALE_COOKIE}=`))?.split("=")[1]) ?? "de";

  function switchTo(locale: string) {
    if (locale === current) return;
    document.cookie = `${LOCALE_COOKIE}=${locale};path=/;max-age=31536000;samesite=lax`;
    window.location.reload();
  }

  return (
    <div
      className={`locale-switch${className ? ` ${className}` : ""}`}
      style={style}
      role="group"
      aria-label="Sprache"
    >
      {LOCALES.map((loc) => (
        <button
          key={loc}
          type="button"
          className={loc === current ? "on" : undefined}
          onClick={() => switchTo(loc)}
        >
          {LOCALE_LABEL[loc]}
        </button>
      ))}
    </div>
  );
}
