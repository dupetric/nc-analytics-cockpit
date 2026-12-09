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
import { AiSettingsSection } from "./AiSettingsSection";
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
  | "sources"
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
  "notifications", "search", "automations", "theme", "ai", "sources", "backupExport",
  "backupImport", "about", "dev",
] as const;

const PLACEHOLDER_KEY: Partial<Record<Section, string>> = {
  audit: "audit",
  versionRetention: "retention",
  notifications: "notifications",
  search: "search",
  automations: "automations",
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

function findSectionLabel(groups: { items: NavItem[] }[], id: Section): string | undefined {
  for (const g of groups) {
    for (const item of g.items) {
      if (isSubgroup(item)) {
        const hit = item.children.find((c) => c.id === id);
        if (hit) return hit.label;
      } else if (item.id === id) {
        return item.label;
      }
    }
  }
  return undefined;
}

export function SettingsPage({ isAdmin = false, brandName, brandLogo = "/logo.svg", brandRepoUrl }: { isAdmin?: boolean; brandName?: string; brandLogo?: string; brandRepoUrl?: string }) {
  const t = useTranslations("settings");
  const [tab, setTab] = useState<"user" | "admin">(isAdmin ? "admin" : "user");
  const [active, setActive] = useState<Section>("overview");
  const [open, setOpen] = useState<Record<string, boolean>>({ usersTeams: true });

  useEffect(() => {
    const sync = () => {
      const v = window.location.hash.replace(/^#/, "");
      if (v === "user") setTab("user");
      else if (isAdmin) {
        setTab("admin");
        const next = sectionFromHash(v);
        setActive(next);
        const g = groupOf(next);
        if (g) setOpen((o) => ({ ...o, [g]: true }));
      } else {
        // Nicht-Admins landen immer in den Benutzer-Einstellungen.
        setTab("user");
      }
    };
    sync();
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, [isAdmin]);

  const selectUser = () => {
    setTab("user");
    window.location.hash = "user";
  };

  const selectAdmin = (id?: Section) => {
    if (!isAdmin) {
      selectUser();
      return;
    }
    setTab("admin");
    const target = id ?? "overview";
    setActive(target);
    const g = groupOf(target);
    if (g) setOpen((o) => ({ ...o, [g]: true }));
    window.location.hash = target;
  };

  const toggle = (label: string) => setOpen((o) => ({ ...o, [label]: !o[label] }));

  // Linke Menüleiste: oben Benutzer-/Admin-Einstellungen, darunter gruppierte Admin-Nav.
  const groups: { label: string; items: NavItem[] }[] = [
    {
      label: t("groups.start"),
      items: [{ id: "overview", label: t("sections.overview") }],
    },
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

  const sectionTitle = findSectionLabel(groups, active) ?? t(`sections.${active}`);

  const renderSection = () => {
    if (active === "overview") return <OverviewSection />;
    if (active === "basics") return <BasicSettingsSection />;
    if (active === "users") return <UsersSection />;
    if (active === "teams") return <TeamsSection />;
    if (active === "tokens") return <TokensSection />;
    if (active === "about") return <AboutSection brandName={brandName} brandLogo={brandLogo} repoUrl={brandRepoUrl} />;
    if (active === "dev") return <DevSection />;
    if (active === "theme") return <DesignSection />;
    if (active === "ai") return <AiSettingsSection />;
    const key = PLACEHOLDER_KEY[active];
    return key ? <PlaceholderSection title={sectionTitle} text={t(`placeholders.${key}`)} repoUrl={brandRepoUrl} /> : null;
  };

  return (
    <div className="settings-page">
      <aside className="settings-nav">
        <div className="nav-group">
          <div className="nav-group-label">{t("title")}</div>
          <button type="button" className={`nav-item${tab === "user" ? " active" : ""}`} onClick={selectUser}>
            {t("userSettingsTitle")}
          </button>
          {isAdmin && (
            <button type="button" className={`nav-item${tab === "admin" ? " active" : ""}`} onClick={() => selectAdmin()}>
              {t("adminSettingsTitle")}
            </button>
          )}
        </div>

        {isAdmin &&
          tab === "admin" &&
          groups.map((g) => (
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
                          <button key={leaf.id} type="button" className={`nav-item sub${active === leaf.id ? " active" : ""}`} onClick={() => selectAdmin(leaf.id)}>
                            {leaf.label}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                ) : (
                  <button key={item.id} type="button" className={`nav-item${active === item.id ? " active" : ""}`} onClick={() => selectAdmin(item.id)}>
                    {item.label}
                  </button>
                ),
              )}
            </div>
          ))}
      </aside>

      <main className="settings-main">
        <div className="section-head">
          <h2>{tab === "user" ? t("user.language") : sectionTitle}</h2>
        </div>
        {tab === "user" ? <UserSettingsSection /> : renderSection()}
      </main>
    </div>
  );
}
