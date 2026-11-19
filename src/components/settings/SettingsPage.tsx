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
type Subgroup = { label: string; children: Leaf[] };
type NavItem = Leaf | Subgroup;

const SECTION_IDS = [
  "overview", "basics", "users", "teams", "tokens", "audit", "versionRetention",
  "notifications", "search", "automations", "theme", "ai", "backupExport",
  "backupImport", "about", "dev",
] as const;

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

function isSubgroup(item: NavItem): item is Subgroup {
  return "children" in item;
}

function sectionFromHash(hash: string): Section {
  const v = hash.replace(/^#/, "");
  return (SECTION_IDS as readonly string[]).includes(v) ? (v as Section) : "overview";
}

function groupOf(section: Section): string | null {
  return section === "users" || section === "teams" ? "usersTeams" : null;
}

export function SettingsPage({ brandName, brandRepoUrl }: { brandName?: string; brandRepoUrl?: string }) {
  const t = useTranslations("settings");
  const [active, setActive] = useState<Section>(() =>
    typeof window !== "undefined" ? sectionFromHash(window.location.hash) : "overview",
  );
  const [open, setOpen] = useState<Record<string, boolean>>({ usersTeams: true });
  const [userSetting, setUserSetting] = useState<"language">("language");

  useEffect(() => {
    const sync = () => {
      const next = sectionFromHash(window.location.hash);
      setActive(next);
      const g = groupOf(next);
      if (g) setOpen((o) => ({ ...o, [g]: true }));
    };
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);

  const select = (id: Section) => {
    const g = groupOf(id);
    if (g) setOpen((o) => ({ ...o, [g]: true }));
    window.location.hash = id;
    setActive(id);
  };

  const toggle = (label: string) => setOpen((o) => ({ ...o, [label]: !o[label] }));

  // Linke Menüleiste (gruppiert) – bleibt bestehen.
  const nav: { label: string; items: NavItem[] }[] = [
    { label: t("groups.start"), items: [{ id: "overview", label: t("sections.overview") }] },
    {
      label: t("groups.admin"),
      items: [
        { id: "basics", label: t("sections.basics") },
        {
          label: t("sections.usersTeams"),
          children: [
            { id: "users", label: t("sections.users") },
            { id: "teams", label: t("sections.teams") },
          ],
        },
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
      <aside className="settings-nav">
        {nav.map((g) => (
          <div key={g.label} className="nav-group">
            <div className="nav-group-label">{g.label}</div>
            {g.items.map((item) =>
              isSubgroup(item) ? (
                <div key={item.label}>
                  <button
                    type="button"
                    className={`nav-item submenu${item.children.some((c) => c.id === active) ? " active" : ""}`}
                    onClick={() => toggle(item.label)}
                    aria-expanded={!!open[item.label]}
                  >
                    <span>{item.label}</span>
                    <span className={`chevron${open[item.label] ? " open" : ""}`}>⌄</span>
                  </button>
                  {open[item.label] && (
                    <div className="nav-sub">
                      {item.children.map((leaf) => (
                        <button
                          key={leaf.id}
                          type="button"
                          className={`nav-item sub${active === leaf.id ? " active" : ""}`}
                          onClick={() => select(leaf.id)}
                        >
                          {leaf.label}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              ) : (
                <button
                  key={item.id}
                  type="button"
                  className={`nav-item${active === item.id ? " active" : ""}`}
                  onClick={() => select(item.id)}
                >
                  {item.label}
                </button>
              ),
            )}
          </div>
        ))}
      </aside>

      <main className="settings-main">
        {/* Benutzer-Einstellungen oben – nur hier die Sprachauswahl */}
        <div className="settings-block" style={{ marginBottom: 18 }}>
          <h2 className="settings-block-title">{t("userSettingsTitle")}</h2>
          <select
            className="select settings-chooser"
            value={userSetting}
            onChange={(e) => setUserSetting(e.target.value as "language")}
            aria-label={t("user.searchLabel")}
          >
            <option value="language">{t("user.language")}</option>
          </select>
          {userSetting === "language" && <UserSettingsSection />}
        </div>

        <div className="section-head">
          <h2>{sectionTitle}</h2>
        </div>
        {renderSection()}
      </main>
    </div>
  );
}
