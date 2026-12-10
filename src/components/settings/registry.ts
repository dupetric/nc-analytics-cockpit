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
  | "adminOverview"
  | "adminAppearance"
  | "adminAccess"
  | "adminDataAi"
  | "adminOperations"
  | "adminSystem";

export type SettingsSectionId =
  | "profile"
  | "appearance"
  | "regional"
  | "myNotifications"
  | "myTokens"
  | "overview"
  | "basics"
  | "theme"
  | "users"
  | "teams"
  | "auth"
  | "tokens"
  | "sources"
  | "ai"
  | "automations"
  | "audit"
  | "versionRetention"
  | "notifications"
  | "search"
  | "backup"
  | "dev"
  | "about";

export type SettingsGroupDef = {
  id: SettingsGroupId;
  scope: SettingsScope;
};

export type SettingsSectionDef = {
  id: SettingsSectionId;
  group: SettingsGroupId;
  adminOnly: boolean;
  /** True when the section is a clearly marked "coming soon" placeholder. */
  placeholder?: boolean;
};

export const SETTINGS_GROUPS: readonly SettingsGroupDef[] = [
  { id: "personal", scope: "personal" },
  { id: "adminOverview", scope: "admin" },
  { id: "adminAppearance", scope: "admin" },
  { id: "adminAccess", scope: "admin" },
  { id: "adminDataAi", scope: "admin" },
  { id: "adminOperations", scope: "admin" },
  { id: "adminSystem", scope: "admin" },
];

/** Authoritative mapping: section -> group -> adminOnly. */
export const SETTINGS_SECTIONS: readonly SettingsSectionDef[] = [
  // Personal settings (every signed-in user)
  { id: "profile", group: "personal", adminOnly: false },
  { id: "appearance", group: "personal", adminOnly: false },
  { id: "regional", group: "personal", adminOnly: false, placeholder: true },
  { id: "myNotifications", group: "personal", adminOnly: false, placeholder: true },
  { id: "myTokens", group: "personal", adminOnly: false, placeholder: true },

  // Administration (admins only)
  { id: "overview", group: "adminOverview", adminOnly: true },

  { id: "basics", group: "adminAppearance", adminOnly: true },
  { id: "theme", group: "adminAppearance", adminOnly: true },

  { id: "users", group: "adminAccess", adminOnly: true },
  { id: "teams", group: "adminAccess", adminOnly: true },
  { id: "auth", group: "adminAccess", adminOnly: true, placeholder: true },
  { id: "tokens", group: "adminAccess", adminOnly: true },

  { id: "sources", group: "adminDataAi", adminOnly: true },
  { id: "ai", group: "adminDataAi", adminOnly: true },
  { id: "automations", group: "adminDataAi", adminOnly: true, placeholder: true },

  { id: "audit", group: "adminOperations", adminOnly: true, placeholder: true },
  { id: "versionRetention", group: "adminOperations", adminOnly: true, placeholder: true },
  { id: "notifications", group: "adminOperations", adminOnly: true, placeholder: true },
  { id: "search", group: "adminOperations", adminOnly: true, placeholder: true },
  { id: "backup", group: "adminOperations", adminOnly: true, placeholder: true },

  { id: "dev", group: "adminSystem", adminOnly: true },
  { id: "about", group: "adminSystem", adminOnly: true },
];

/** Legacy hash deep-links mapped to their current section id. */
export const LEGACY_SECTION_ALIASES: Readonly<Record<string, SettingsSectionId>> = {
  user: "appearance",
  backupExport: "backup",
  backupImport: "backup",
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
