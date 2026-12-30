import { mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "./atomic-write";
import { getConfig } from "./config";
import { getPool, isDatabaseConfigured, query } from "./db/pool";
import type { Design } from "./design-tokens";
import {
  THEME_COLOR_KEYS,
  themeDefaults,
  normalizeColor,
  onFill,
  type ThemeColors,
  type ThemeConfig,
} from "./theme-tokens";

// Konstanten/Typen für Clients: siehe ./theme-tokens (client-safe).
// (bewusst KEIN Re-Export hiervon, damit Server-Importe nicht ins Client-Bundle ziehen)

/*
 * Whitelabel-Design (Issue #17, Phase 2; angelehnt an shiryo ThemeSection):
 * Markenfarben je Theme (Dark/Light) via settings-Tabelle oder
 * SETTINGS_DIR/theme.json überschreibbar – bewusst nur die Identitätsfarben;
 * lesbare Beschriftungen werden abgeleitet. Die Werte werden als CSS-Variablen
 * auf :root angewendet (themeCss); Charts lesen ihre Farben über chartTheme()
 * aus denselben Variablen und folgen automatisch.
 */

function themeFile(): string {
  return path.resolve(process.cwd(), getConfig().SETTINGS_DIR, "theme.json");
}

export function themeCss(theme: ThemeConfig, design: Design): string {
  const block = (colors: ThemeColors, light: boolean) => {
    const onLink = onFill(colors.link, light ? "#ffffff" : design === "netcup" ? "#1e2855" : colors.bg);
    const onCta = design === "netcup" ? onLink : onFill(light ? "#212836" : "#f1f1f1", light ? "#ffffff" : colors.bg);
    return [...THEME_COLOR_KEYS.map((k) => `--${k}:${colors[k]}`), `--on-link:${onLink}`, `--on-cta:${onCta}`].join(";");
  };
  // `html:root[data-design=…]` outranks the design blocks in globals.css, so an override wins
  const root = `html:root[data-design="${design}"]`;
  return `${root}{${block(theme.dark, false)}} ${root}[data-theme="light"]{${block(theme.light, true)}}`;
}

function applyThemePatch(rawInput: unknown, base: ThemeConfig): ThemeConfig {
  const raw = rawInput as Partial<Record<"light" | "dark", Partial<ThemeColors>>> | undefined;
  if (!raw || typeof raw !== "object") return base;
  for (const side of ["light", "dark"] as const) {
    const patch = raw[side];
    if (!patch || typeof patch !== "object") continue;
    for (const key of THEME_COLOR_KEYS) {
      const value = (patch as Partial<ThemeColors>)[key];
      const normalized = typeof value === "string" ? normalizeColor(value) : undefined;
      if (normalized) base[side][key] = normalized;
    }
  }
  return base;
}

/** Effective theme: settings['theme'] (DB or SETTINGS_DIR/theme.json) over design defaults. */
export async function loadTheme(design: Design = "netcup"): Promise<ThemeConfig> {
  const base: ThemeConfig = JSON.parse(JSON.stringify(themeDefaults(design)));
  try {
    if (isDatabaseConfigured()) {
      const rows = await query<{ value: unknown }>(`SELECT value FROM settings WHERE key = 'theme'`);
      return applyThemePatch(rows[0]?.value, base);
    }
    const raw = JSON.parse(await readFile(themeFile(), "utf8")) as unknown;
    return applyThemePatch(raw, base);
  } catch {
    return base;
  }
}

/** Persists the overridable colors into settings['theme'] (DB) or SETTINGS_DIR/theme.json. */
export async function saveTheme(theme: Partial<Record<"light" | "dark", Partial<ThemeColors>>>): Promise<void> {
  const clean: Record<"light" | "dark", Partial<ThemeColors>> = { light: {}, dark: {} };
  for (const side of ["light", "dark"] as const) {
    const patch = theme[side];
    if (!patch || typeof patch !== "object") continue;
    for (const key of THEME_COLOR_KEYS) {
      const value = (patch as Partial<ThemeColors>)[key];
      const normalized = typeof value === "string" ? normalizeColor(value) : undefined;
      if (normalized) clean[side][key] = normalized;
    }
  }
  const value = JSON.stringify(clean);
  if (isDatabaseConfigured()) {
    await getPool().query(
      `INSERT INTO settings (key, value, updated_at) VALUES ('theme', $1, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [value],
    );
    return;
  }
  const file = themeFile();
  await mkdir(path.dirname(file), { recursive: true });
  await writeFileAtomic(file, value);
}

/** Clears persisted theme color overrides so design defaults apply again. */
export async function resetTheme(): Promise<void> {
  if (isDatabaseConfigured()) {
    await getPool().query(`DELETE FROM settings WHERE key = 'theme'`);
    return;
  }
  await rm(themeFile(), { force: true });
}
