/**
 * Single source of truth for all /settings sections, their navigation group,
 * and whether they are restricted to admins.
 *
 * Non-admins never receive admin sections in the navigation and cannot open
 * them via URL hash deep-links (see `resolveSection`). Server-side API routes
 * under `/api/admin/*` keep their own independent admin checks.
 */

export type SettingsScope = "personal" | "admin";

export type SettingsGroupId =
  | "personal"
  | "adminInstance"
  | "adminAccess"
  | "adminDataAi";

export type SettingsSectionId =
  | "profile"
  | "appearance"
  | "overview"
  | "audit"
  | "branding"
  | "about"
  | "users"
  | "teams"
  | "tokens"
  | "sources"
  | "alerts"
  | "ai";

export type SettingsGroupDef = {
  id: SettingsGroupId;
  scope: SettingsScope;
};

export type SettingsSectionDef = {
  id: SettingsSectionId;
  group: SettingsGroupId;
  adminOnly: boolean;
};

export const SETTINGS_GROUPS: readonly SettingsGroupDef[] = [
  { id: "personal", scope: "personal" },
  { id: "adminInstance", scope: "admin" },
  { id: "adminAccess", scope: "admin" },
  { id: "adminDataAi", scope: "admin" },
];

/** Authoritative mapping: section -> group -> adminOnly. */
export const SETTINGS_SECTIONS: readonly SettingsSectionDef[] = [
  // Personal settings (every signed-in user)
  { id: "profile", group: "personal", adminOnly: false },
  { id: "appearance", group: "personal", adminOnly: false },

  // Administration (admins only)
  { id: "overview", group: "adminInstance", adminOnly: true },
  { id: "audit", group: "adminInstance", adminOnly: true },
  { id: "branding", group: "adminInstance", adminOnly: true },
  { id: "about", group: "adminInstance", adminOnly: true },

  { id: "users", group: "adminAccess", adminOnly: true },
  { id: "teams", group: "adminAccess", adminOnly: true },
  { id: "tokens", group: "adminAccess", adminOnly: true },

  { id: "sources", group: "adminDataAi", adminOnly: true },
  { id: "alerts", group: "adminDataAi", adminOnly: true },
  { id: "ai", group: "adminDataAi", adminOnly: true },
];

/**
 * Legacy and removed section hash deep-links mapped to an active section.
 * Admin-only targets automatically fall back to `defaultSection(false)` ("profile")
 * for non-admins in `resolveSection`.
 */
export const LEGACY_SECTION_ALIASES: Readonly<Record<string, SettingsSectionId>> = {
  user: "appearance",
  regional: "appearance",
  myNotifications: "profile",
  myTokens: "tokens",
  basics: "branding",
  theme: "branding",
  auth: "users",
  automations: "alerts",
  versionRetention: "overview",
  notifications: "alerts",
  search: "overview",
  backup: "overview",
  backupExport: "overview",
  backupImport: "overview",
  dev: "tokens",
};

const SECTION_MAP = new Map<string, SettingsSectionDef>(SETTINGS_SECTIONS.map((s) => [s.id, s]));

export function defaultSection(isAdmin: boolean): SettingsSectionId {
  return isAdmin ? "overview" : "profile";
}

export function getSection(id: SettingsSectionId): SettingsSectionDef {
  return SECTION_MAP.get(id) ?? SETTINGS_SECTIONS[0];
}

export function canAccessSection(id: SettingsSectionId, isAdmin: boolean): boolean {
  const def = SECTION_MAP.get(id);
  return Boolean(def && (!def.adminOnly || isAdmin));
}

export function visibleSections(isAdmin: boolean): SettingsSectionDef[] {
  return SETTINGS_SECTIONS.filter((s) => !s.adminOnly || isAdmin);
}

export function visibleGroups(isAdmin: boolean): { group: SettingsGroupDef; items: SettingsSectionDef[] }[] {
  const allowed = visibleSections(isAdmin);
  return SETTINGS_GROUPS.map((group) => ({
    group,
    items: allowed.filter((s) => s.group === group.id),
  })).filter((entry) => entry.items.length > 0);
}

/**
 * Resolves a URL hash (with or without leading `#`) to an allowed section id.
 * Unknown hashes or admin sections requested by non-admins fall back to `defaultSection`.
 */
export function resolveSection(hash: string, isAdmin: boolean): SettingsSectionId {
  const raw = hash.replace(/^#/, "").trim();
  if (!raw) return defaultSection(isAdmin);
  const mapped = LEGACY_SECTION_ALIASES[raw] ?? raw;
  const def = SECTION_MAP.get(mapped);
  if (!def || (def.adminOnly && !isAdmin)) return defaultSection(isAdmin);
  return def.id;
}
