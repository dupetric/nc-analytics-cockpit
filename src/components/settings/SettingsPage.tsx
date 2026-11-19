"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { OverviewSection } from "./OverviewSection";
import { BasicSettingsSection } from "./BasicSettingsSection";
import { UsersSection } from "./UsersSection";
import { TeamsSection } from "./TeamsSection";
import { TokensSection } from "./TokensSection";
import { AboutSection } from "./AboutSection";
import { DevSection } from "./DevSection";
import { DesignSection } from "./DesignSection";
import { PlaceholderSection } from "./PlaceholderSection";
import { UserSettingsSection } from "./UserSettingsSection";

type Section =
  | "overview"
  | "basics"
  | "users"
  | "teams"
  | "tokens"
  | "audit"
  | "versionRetention"
  | "notifications"
  | "search"
  | "automations"
  | "theme"
  | "ai"
  | "backupExport"
  | "backupImport"
  | "about"
  | "dev";

type Leaf = { id: Section; label: string };

const SECTION_IDS = [
  "overview", "basics", "users", "teams", "tokens", "audit", "versionRetention",
  "notifications", "search", "automations", "theme", "ai", "backupExport",
  "backupImport", "about", "dev",
] as const;

/** id → Platzhalter-Key; fehlt = implementiert/kommt gesondert. */
const PLACEHOLDER_KEY: Partial<Record<Section, string>> = {
  audit: "audit",
  versionRetention: "retention",
  notifications: "notifications",
  search: "search",
  automations: "automations",
  ai: "ai",
  backupExport: "backupExport",
  backupImport: "backupImport",
};

function sectionFromHash(hash: string): Section {
  const v = hash.replace(/^#/, "");
  return (SECTION_IDS as readonly string[]).includes(v) ? (v as Section) : "overview";
}

export function SettingsPage({ brandName, brandRepoUrl }: { brandName?: string; brandRepoUrl?: string }) {
  const t = useTranslations("settings");
  const [active, setActive] = useState<Section>(() =>
    typeof window !== "undefined" ? sectionFromHash(window.location.hash) : "overview",
  );
  const [userSetting, setUserSetting] = useState<"language">("language");

  useEffect(() => {
    const sync = () => setActive(sectionFromHash(window.location.hash));
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);

  const select = (id: Section) => {
    window.location.hash = id;
    setActive(id);
  };

  // Admin-Sektionen nach Gruppen (als <optgroup> im langen Dropdown).
  const groups: { label: string; items: Leaf[] }[] = [
    { label: t("groups.start"), items: [{ id: "overview", label: t("sections.overview") }] },
    {
      label: t("groups.admin"),
      items: [
        { id: "basics", label: t("sections.basics") },
        { id: "users", label: `${t("sections.usersTeams")} › ${t("sections.users")}` },
        { id: "teams", label: `${t("sections.usersTeams")} › ${t("sections.teams")}` },
        { id: "tokens", label: t("sections.tokens") },
      ],
    },
    {
      label: t("groups.system"),
      items: [
        { id: "audit", label: t("sections.audit") },
        { id: "versionRetention", label: t("sections.retention") },
        { id: "notifications", label: t("sections.notifications") },
        { id: "search", label: t("sections.search") },
        { id: "automations", label: t("sections.automations") },
      ],
    },
    { label: t("groups.appearance"), items: [{ id: "theme", label: t("sections.theme") }] },
    { label: t("groups.intelligence"), items: [{ id: "ai", label: t("sections.ai") }] },
    {
      label: t("groups.data"),
      items: [
        { id: "backupExport", label: t("sections.backupExport") },
        { id: "backupImport", label: t("sections.backupImport") },
      ],
    },
    {
      label: t("groups.about"),
      items: [
        { id: "about", label: t("sections.aboutSection") },
        { id: "dev", label: t("sections.dev") },
      ],
    },
  ];

  const sectionTitle = t(`sections.${active}`);

  const renderSection = () => {
    if (active === "overview") return <OverviewSection />;
    if (active === "basics") return <BasicSettingsSection />;
    if (active === "users") return <UsersSection />;
    if (active === "teams") return <TeamsSection />;
    if (active === "tokens") return <TokensSection />;
    if (active === "about") return <AboutSection brandName={brandName} repoUrl={brandRepoUrl} />;
    if (active === "dev") return <DevSection />;
    if (active === "theme") return <DesignSection />;
    const key = PLACEHOLDER_KEY[active];
    return key ? <PlaceholderSection title={sectionTitle} text={t(`placeholders.${key}`)} repoUrl={brandRepoUrl} /> : null;
  };

  return (
    <div className="settings-page">
      <div className="settings-block">
        <h2 className="settings-block-title">{t("userSettingsTitle")}</h2>
        <select className="select settings-chooser" value={userSetting} onChange={(e) => setUserSetting(e.target.value as "language")} aria-label={t("user.searchLabel")}>
          <option value="language">{t("user.language")}</option>
        </select>
        {userSetting === "language" && <UserSettingsSection />}
      </div>

      <div className="settings-block">
        <h2 className="settings-block-title">{t("adminSettingsTitle")}</h2>
        <select
          className="select settings-chooser"
          value={active}
          onChange={(e) => select(e.target.value as Section)}
          aria-label={t("adminSettingsTitle")}
        >
          {groups.map((g) => (
            <optgroup key={g.label} label={g.label}>
              {g.items.map((leaf) => (
                <option key={leaf.id} value={leaf.id}>
                  {leaf.label}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
        <main className="settings-main">
          <div className="section-head">
            <h2>{sectionTitle}</h2>
          </div>
          {renderSection()}
        </main>
      </div>
    </div>
  );
}
