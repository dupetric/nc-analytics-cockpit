import { getPool, isDatabaseConfigured, query } from "./db/pool";
import {
  THEME_COLOR_KEYS,
  THEME_DEFAULTS,
  normalizeColor,
  type ThemeColors,
  type ThemeConfig,
} from "./theme-tokens";

// Konstanten/Typen für Clients: siehe ./theme-tokens (client-safe).
// (bewusst KEIN Re-Export hiervon, damit Server-Importe nicht ins Client-Bundle ziehen)

/*
 * Whitelabel-Design (Issue #17, Phase 2; angelehnt an shiryo ThemeSection):
 * Markenfarben je Theme (Dark/Light) via settings-Tabelle überschreibbar –
 * bewusst nur die Identitätsfarben; Text-/Kontrast-Tokens bleiben fest. Die
 * Werte werden als CSS-Variablen auf :root angewendet (themeCss); Charts lesen
 * ihre Farben über chartTheme() aus denselben Variablen und folgen automatisch.
 */

export function themeCss(theme: ThemeConfig): string {
  const block = (colors: ThemeColors) => THEME_COLOR_KEYS.map((k) => `--${k}:${colors[k]}`).join(";");
  return `:root{${block(theme.dark)}} :root[data-theme="light"]{${block(theme.light)}}`;
}

/** Effective theme: DB row settings['theme'] (partial) over the defaults. */
export async function loadTheme(): Promise<ThemeConfig> {
  const base: ThemeConfig = JSON.parse(JSON.stringify(THEME_DEFAULTS));
  if (!isDatabaseConfigured()) return base;
  try {
    const rows = await query<{ value: unknown }>(`SELECT value FROM settings WHERE key = 'theme'`);
    const raw = rows[0]?.value as Partial<Record<"light" | "dark", Partial<ThemeColors>>> | undefined;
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
  } catch {
    return base;
  }
}

/** Persists the overridable colors (only defined/valid entries) into settings['theme']. */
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
  const pool = getPool();
  await pool.query(
    `INSERT INTO settings (key, value, updated_at) VALUES ('theme', $1, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [JSON.stringify(clean)],
  );
}
