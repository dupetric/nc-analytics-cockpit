import { getConfig } from "./config";

/**
 * Branding/Identity for whitelabel deployments (Issue #17). Single source for
 * name, subtitle, description, logo and optional repo URL – everything is read
 * from config (BRAND_*) and has a neutral default (no netcup references).
 * Theme colours are Phase 2 (configurable tokens per theme).
 */
export type Brand = {
  name: string;
  sub: string;
  description: string;
  logo: string;
  repoUrl?: string;
};

export function getBrand(): Brand {
  const cfg = getConfig();
  return {
    name: cfg.BRAND_NAME,
    sub: cfg.BRAND_SUB,
    description: cfg.BRAND_DESCRIPTION,
    logo: cfg.BRAND_LOGO,
    repoUrl: cfg.BRAND_REPO_URL,
  };
}
