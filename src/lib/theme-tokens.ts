/*
 * Client-sichere Theme-Konstanten (Whitelabel-Design, Issue #17). Keine
 * Server-Imports (kein db/pool) – damit Settings-Komponenten sie nutzen können.
 */
export const THEME_COLOR_KEYS = ["bg", "panel", "link", "accent", "lime"] as const;
export type ThemeColorKey = (typeof THEME_COLOR_KEYS)[number];
export type ThemeColors = Record<ThemeColorKey, string>;
export type ThemeConfig = { light: ThemeColors; dark: ThemeColors };

/** Müssen mit dem Standard in globals.css übereinstimmen (beide Blöcke). */
export const THEME_DEFAULTS: ThemeConfig = {
  dark: { bg: "#0a142d", panel: "#141e41", link: "#00c8be", accent: "#00c8be", lime: "#beff82" },
  light: { bg: "#f3f6f9", panel: "#ffffff", link: "#00807a", accent: "#00a89f", lime: "#7fae00" },
};

/** Anexia design: must match the `[data-design="anexia"]` blocks in globals.css. */
export const THEME_DEFAULTS_ANEXIA: ThemeConfig = {
  dark: { bg: "#131720", panel: "#212836", link: "#afa7f5", accent: "#6c5cf8", lime: "#b0ff58" },
  light: { bg: "#f1f1f1", panel: "#ffffff", link: "#4733f6", accent: "#4733f6", lime: "#5e9e14" },
};

/** The default colors of a design (what "Reset" restores and what an override replaces). */
export function themeDefaults(design: "netcup" | "anexia"): ThemeConfig {
  return design === "anexia" ? THEME_DEFAULTS_ANEXIA : THEME_DEFAULTS;
}

const HEX6 = /^#[0-9a-fA-F]{6}$/;
const HEX3 = /^#[0-9a-fA-F]{3}$/;

/** Normalizes to #rrggbb, or returns undefined when invalid. */
export function normalizeColor(value: string): string | undefined {
  const v = value.trim();
  if (HEX6.test(v)) return v.toLowerCase();
  if (HEX3.test(v)) {
    const parts = v.slice(1).split("").map((c) => c + c);
    return `#${parts.join("").toLowerCase()}`;
  }
  return undefined;
}

/** WCAG contrast of two normalized sRGB colors, independent of the selected design. */
export function contrastRatio(a: string, b: string): number {
  const luminance = (hex: string) => {
    const [r, g, blue] = [1, 3, 5].map(i => {
      const v = parseInt(hex.slice(i, i + 2), 16) / 255;
      return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * blue;
  };
  const x = luminance(a), y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** Keep the brand's intended foreground when legible; adapt labels on custom fills. */
export function onFill(fill: string, preferred: string): string {
  if (contrastRatio(fill, preferred) >= 4.5) return preferred;
  return contrastRatio(fill, "#ffffff") >= contrastRatio(fill, "#000000") ? "#ffffff" : "#000000";
}
