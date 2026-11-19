import { getConfig } from "./config";
import { getPool, isDatabaseConfigured, query } from "./db/pool";

export type Brand = {
  name: string;
  sub: string;
  description: string;
  logo: string;
  repoUrl?: string;
};

export function brandDefaults(): Brand {
  const cfg = getConfig();
  return {
    name: cfg.BRAND_NAME,
    sub: cfg.BRAND_SUB,
    description: cfg.BRAND_DESCRIPTION,
    logo: cfg.BRAND_LOGO,
    repoUrl: cfg.BRAND_REPO_URL,
  };
}

/**
 * Effective branding (Issue #17): DB row `settings['brand']` overrides the
 * `BRAND_*` env defaults. Never throws – on DB failure it falls back to the
 * defaults so the UI never breaks.
 */
export async function loadBrand(): Promise<Brand> {
  const base = brandDefaults();
  if (!isDatabaseConfigured()) return base;
  try {
    const rows = await query<{ value: unknown }>(`SELECT value FROM settings WHERE key = 'brand'`);
    const v = rows[0]?.value;
    if (!v || typeof v !== "object") return base;
    const p = v as Partial<Brand>;
    return {
      name: typeof p.name === "string" && p.name.trim() ? p.name.trim() : base.name,
      sub: typeof p.sub === "string" && p.sub.trim() ? p.sub.trim() : base.sub,
      description: typeof p.description === "string" && p.description.trim() ? p.description.trim() : base.description,
      logo: typeof p.logo === "string" && p.logo.startsWith("/") ? p.logo : base.logo,
      repoUrl: typeof p.repoUrl === "string" && p.repoUrl.trim() ? p.repoUrl.trim() : base.repoUrl,
    };
  } catch {
    return base;
  }
}

/** Upserts the branding into the settings table (admin-managed, Grundeinstellungen). */
export async function saveBrand(brand: Brand): Promise<void> {
  const pool = getPool();
  await pool.query(
    `INSERT INTO settings (key, value, updated_at) VALUES ('brand', $1, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [JSON.stringify(brand)],
  );
}
