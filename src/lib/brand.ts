import { mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "./atomic-write";
import { getConfig } from "./config";
import { getPool, isDatabaseConfigured, query } from "./db/pool";

export type Brand = {
  name: string;
  sub: string;
  description: string;
  logo: string;
  favicon?: string;
  repoUrl?: string;
  supportEmail?: string;
  supportUrl?: string;
  imprintUrl?: string;
  privacyUrl?: string;
  copyright?: string;
};

const SUPPORT_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const MAX_BRAND_COPYRIGHT_LEN = 160;

export function sanitizeLocalPath(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || !trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.includes("//") || trimmed.includes("..") || trimmed.includes("\\")) {
    return undefined;
  }
  return trimmed;
}

export function sanitizeHttpUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

export function sanitizeEmail(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || !SUPPORT_EMAIL_RE.test(trimmed)) return undefined;
  return trimmed;
}

export function sanitizeCopyright(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > MAX_BRAND_COPYRIGHT_LEN ? trimmed.slice(0, MAX_BRAND_COPYRIGHT_LEN) : trimmed;
}

export function sanitizeBrandName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.replace(/[\r\n]+/g, " ").trim();
  return normalized || undefined;
}

function brandFile(): string {
  return path.resolve(process.cwd(), getConfig().SETTINGS_DIR, "brand.json");
}

export function brandDefaults(): Brand {
  const cfg = getConfig();
  return {
    name: sanitizeBrandName(cfg.BRAND_NAME) ?? "Analytics Cockpit",
    sub: cfg.BRAND_SUB,
    description: cfg.BRAND_DESCRIPTION,
    logo: sanitizeLocalPath(cfg.BRAND_LOGO) ?? "/logo.svg",
    favicon: sanitizeLocalPath(cfg.BRAND_FAVICON),
    repoUrl: sanitizeHttpUrl(cfg.BRAND_REPO_URL),
    supportEmail: sanitizeEmail(cfg.BRAND_SUPPORT_EMAIL),
    supportUrl: sanitizeHttpUrl(cfg.BRAND_SUPPORT_URL),
    imprintUrl: sanitizeHttpUrl(cfg.BRAND_IMPRINT_URL),
    privacyUrl: sanitizeHttpUrl(cfg.BRAND_PRIVACY_URL),
    copyright: sanitizeCopyright(cfg.BRAND_COPYRIGHT),
  };
}

export function validateBrand(input: unknown): Brand {
  const v = (input ?? {}) as Partial<Brand>;
  const name = sanitizeBrandName(v.name) ?? "";
  if (!name) throw new Error("Name darf nicht leer sein.");

  let logo = "/logo.svg";
  if (typeof v.logo === "string" && v.logo.trim()) {
    const safeLogo = sanitizeLocalPath(v.logo);
    if (!safeLogo) throw new Error("Logo-Pfad muss mit / beginnen und darf keine .. oder // enthalten.");
    logo = safeLogo;
  }

  let favicon: string | undefined;
  if (typeof v.favicon === "string" && v.favicon.trim()) {
    const safeFavicon = sanitizeLocalPath(v.favicon);
    if (!safeFavicon) throw new Error("Favicon-Pfad muss mit / beginnen und darf keine .. oder // enthalten.");
    favicon = safeFavicon;
  }

  const checkUrl = (raw: unknown, label: string): string | undefined => {
    if (typeof raw !== "string" || !raw.trim()) return undefined;
    const safe = sanitizeHttpUrl(raw);
    if (!safe) throw new Error(`${label} muss eine gültige http(s)-URL sein.`);
    return safe;
  };

  let supportEmail: string | undefined;
  if (typeof v.supportEmail === "string" && v.supportEmail.trim()) {
    const safeEmail = sanitizeEmail(v.supportEmail);
    if (!safeEmail) throw new Error("Support-E-Mail-Adresse ist ungültig.");
    supportEmail = safeEmail;
  }

  let copyright: string | undefined;
  if (typeof v.copyright === "string" && v.copyright.trim()) {
    const trimmed = v.copyright.trim();
    if (trimmed.length > MAX_BRAND_COPYRIGHT_LEN) {
      throw new Error(`Copyright-Hinweis darf maximal ${MAX_BRAND_COPYRIGHT_LEN} Zeichen lang sein.`);
    }
    copyright = trimmed;
  }

  return {
    name,
    sub: typeof v.sub === "string" ? v.sub.trim() : "",
    description: typeof v.description === "string" ? v.description.trim() : "",
    logo,
    favicon,
    repoUrl: checkUrl(v.repoUrl, "BRAND_REPO_URL"),
    supportEmail,
    supportUrl: checkUrl(v.supportUrl, "Support-URL"),
    imprintUrl: checkUrl(v.imprintUrl, "Impressum-URL"),
    privacyUrl: checkUrl(v.privacyUrl, "Datenschutz-URL"),
    copyright,
  };
}

function mergeBrand(raw: unknown, base: Brand): Brand {
  if (!raw || typeof raw !== "object") return base;
  const p = raw as Partial<Brand>;
  return {
    name: sanitizeBrandName(p.name) ?? base.name,
    sub: typeof p.sub === "string" && p.sub.trim() ? p.sub.trim() : base.sub,
    description: typeof p.description === "string" && p.description.trim() ? p.description.trim() : base.description,
    logo: sanitizeLocalPath(p.logo) ?? base.logo,
    favicon: sanitizeLocalPath(p.favicon) ?? base.favicon,
    repoUrl: sanitizeHttpUrl(p.repoUrl) ?? base.repoUrl,
    supportEmail: sanitizeEmail(p.supportEmail) ?? base.supportEmail,
    supportUrl: sanitizeHttpUrl(p.supportUrl) ?? base.supportUrl,
    imprintUrl: sanitizeHttpUrl(p.imprintUrl) ?? base.imprintUrl,
    privacyUrl: sanitizeHttpUrl(p.privacyUrl) ?? base.privacyUrl,
    copyright: sanitizeCopyright(p.copyright) ?? base.copyright,
  };
}

/**
 * Effective branding (Issue #17): `settings['brand']` (database, or a JSON
 * file in `SETTINGS_DIR` without one) overrides the `BRAND_*` env defaults.
 * Never throws – on any failure it falls back to the defaults so the UI never breaks.
 */
export async function loadBrand(): Promise<Brand> {
  const base = brandDefaults();
  try {
    if (isDatabaseConfigured()) {
      const rows = await query<{ value: unknown }>(`SELECT value FROM settings WHERE key = 'brand'`);
      return mergeBrand(rows[0]?.value, base);
    }
    const raw = JSON.parse(await readFile(brandFile(), "utf8")) as unknown;
    return mergeBrand(raw, base);
  } catch {
    return base;
  }
}

/** Upserts the branding into `settings['brand']` (DB) or `SETTINGS_DIR/brand.json`. */
export async function saveBrand(brand: Brand): Promise<void> {
  const clean = validateBrand(brand);
  const value = JSON.stringify(clean);
  if (isDatabaseConfigured()) {
    await getPool().query(
      `INSERT INTO settings (key, value, updated_at) VALUES ('brand', $1, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [value],
    );
    return;
  }
  const file = brandFile();
  await mkdir(path.dirname(file), { recursive: true });
  await writeFileAtomic(file, value);
}

/** Clears persisted branding overrides so env defaults (`BRAND_*`) apply again. */
export async function resetBrand(): Promise<void> {
  if (isDatabaseConfigured()) {
    await getPool().query(`DELETE FROM settings WHERE key = 'brand'`);
    return;
  }
  await rm(brandFile(), { force: true });
}
