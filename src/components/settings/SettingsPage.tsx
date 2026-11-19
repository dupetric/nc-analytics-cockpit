"use client";

import { useEffect, useState } from "react";
import { OverviewSection } from "./OverviewSection";
import { BasicSettingsSection } from "./BasicSettingsSection";
import { UsersSection } from "./UsersSection";
import { TeamsSection } from "./TeamsSection";
import { TokensSection } from "./TokensSection";
import { AboutSection } from "./AboutSection";
import { DevSection } from "./DevSection";
import { DesignSection } from "./DesignSection";
import { PlaceholderSection } from "./PlaceholderSection";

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

const NAV: { label: string; items: NavItem[] }[] = [
  { label: "Start", items: [{ id: "overview", label: "Übersicht" }] },
  {
    label: "Verwaltung",
    items: [
      { id: "basics", label: "Grundeinstellungen" },
      {
        label: "Benutzer & Teams",
        children: [
          { id: "users", label: "Benutzer" },
          { id: "teams", label: "Teams" },
        ],
      },
      { id: "tokens", label: "Zugriffstokens" },
    ],
  },
  {
    label: "System",
    items: [
      { id: "audit", label: "Audit-Log" },
      { id: "versionRetention", label: "Aufbewahrung" },
      { id: "notifications", label: "Benachrichtigungen" },
      { id: "search", label: "Suche" },
      { id: "automations", label: "Automatisierungen" },
    ],
  },
  { label: "Darstellung", items: [{ id: "theme", label: "Design" }] },
  { label: "Intelligenz", items: [{ id: "ai", label: "KI-Einstellungen" }] },
  {
    label: "Daten",
    items: [
      { id: "backupExport", label: "Backup Export" },
      { id: "backupImport", label: "Backup Import" },
    ],
  },
  { label: "Über", items: [{ id: "about", label: "Über" }, { id: "dev", label: "Entwicklerinformationen" }] },
];

const TITLES: Record<Section, string> = {
  overview: "Übersicht",
  basics: "Grundeinstellungen",
  users: "Benutzer",
  teams: "Teams",
  tokens: "Zugriffstokens",
  audit: "Audit-Log",
  versionRetention: "Aufbewahrung",
  notifications: "Benachrichtigungen",
  search: "Suche",
  automations: "Automatisierungen",
  theme: "Design",
  ai: "KI-Einstellungen",
  backupExport: "Backup Export",
  backupImport: "Backup Import",
  about: "Über",
  dev: "Entwicklerinformationen",
};

const PLACEHOLDERS: Partial<Record<Section, string>> = {
  audit: "Das Audit-Log wird aktuell nur in die Logs geschrieben (event/sub). Die durchsuchbare Ansicht folgt mit der Persistenz in der Datenbank (Issue #4).",
  versionRetention: "Aufbewahrung historischer Daten (z. B. automatisches Löschen alter Snapshots) folgt.",
  notifications: "Benachrichtigungen (täglicher Report, Alarme bei Handlungsbedarf) sind geplant.",
  search: "Suche über Berichte/Kennzahlen – aktuell nicht vorgesehen.",
  automations: "Automatisierungen (Scheduler für Reports, Versand) folgen.",
  ai: "Die LLM-Konfiguration ist heute über Umgebungsvariablen gesetzt. Die Bedienung über die UI kommt mit der Datenbank-Persistenz (Issue #4).",
  backupExport: "Export der Daten (Benutzer, Rollen, Teams, Berichte, Kennzahlverlauf) folgt basierend auf der Datenbank (Issue #4).",
  backupImport: "Import der Daten folgt basierend auf der Datenbank (Issue #4).",
};

function isSubgroup(item: NavItem): item is Subgroup {
  return "children" in item;
}

function sectionFromHash(hash: string): Section {
  const v = hash.replace(/^#/, "");
  return v in TITLES ? (v as Section) : "overview";
}

/** Group whose children contain the section (if any) – to keep it open. */
function groupOf(section: Section): string | null {
  for (const g of NAV) {
    for (const item of g.items) {
      if (isSubgroup(item) && item.children.some((c) => c.id === section)) return item.label;
    }
  }
  return null;
}

export function SettingsPage({ brandName, brandRepoUrl }: { brandName?: string; brandRepoUrl?: string }) {
  const [active, setActive] = useState<Section>(() =>
    typeof window !== "undefined" ? sectionFromHash(window.location.hash) : "overview",
  );
  const [open, setOpen] = useState<Record<string, boolean>>({ "Benutzer & Teams": true });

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

  const renderSection = () => {
    if (active === "overview") return <OverviewSection />;
    if (active === "basics") return <BasicSettingsSection />;
    if (active === "users") return <UsersSection />;
    if (active === "teams") return <TeamsSection />;
    if (active === "tokens") return <TokensSection />;
    if (active === "about") return <AboutSection brandName={brandName} repoUrl={brandRepoUrl} />;
    if (active === "dev") return <DevSection />;
    if (active === "theme") return <DesignSection />;
    const placeholder = PLACEHOLDERS[active];
    return placeholder ? <PlaceholderSection title={TITLES[active]} text={placeholder} repoUrl={brandRepoUrl} /> : null;
  };

  return (
    <div className="settings-page">
      <aside className="settings-nav">
        {NAV.map((g) => (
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
        <div className="section-head">
          <h2>{TITLES[active]}</h2>
        </div>
        {renderSection()}
      </main>
    </div>
  );
}
