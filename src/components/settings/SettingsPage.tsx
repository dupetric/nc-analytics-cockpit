"use client";

import { useEffect, useState } from "react";
import { UsersSection } from "./UsersSection";
import { TeamsSection } from "./TeamsSection";
import { PlaceholderSection } from "./PlaceholderSection";

type Section = "users" | "teams" | "audit" | "ai" | "backup" | "notifications" | "basic";

type Leaf = { id: Section; label: string };
type Subgroup = { label: string; children: Leaf[] };
type NavEntry = Leaf | Subgroup;

const GROUPS: { label: string; items: NavEntry[] }[] = [
  {
    label: "Verwaltung",
    items: [
      {
        label: "Benutzer & Zugang",
        children: [
          { id: "users", label: "Benutzer" },
          { id: "teams", label: "Teams & Subteams" },
        ],
      },
    ],
  },
  {
    label: "System",
    items: [
      { id: "audit", label: "Audit-Log" },
      { id: "ai", label: "KI-Einstellungen" },
      { id: "backup", label: "Backup Export/Import" },
      { id: "notifications", label: "Benachrichtigungen" },
      { id: "basic", label: "Grundeinstellungen" },
    ],
  },
];

const TITLES: Record<Section, string> = {
  users: "Benutzer",
  teams: "Teams & Subteams",
  audit: "Audit-Log",
  ai: "KI-Einstellungen",
  backup: "Backup Export/Import",
  notifications: "Benachrichtigungen",
  basic: "Grundeinstellungen",
};

const PLACEHOLDERS: Partial<Record<Section, { text: string }>> = {
  audit: {
    text: "Das Audit-Log wird aktuell nur in die Logs geschrieben (event/sub). Die durchsuchbare Ansicht folgt mit der Persistenz in der Datenbank (Issue #4).",
  },
  ai: {
    text: "LLM-Konfiguration (Modelle, Reasoning, Keys, TiDi-Tool-Allowlist) ist heute über Umgebungsvariablen gesetzt. Die Bedienung über die UI kommt mit der Datenbank-Persistenz.",
  },
  backup: {
    text: "Export/Import der Daten (Benutzer, Rollen, Teams, Berichte, Kennzahlverlauf) folgt – basiert auf der Datenbank (Issue #4).",
  },
  notifications: {
    text: "Benachrichtigungen (täglicher Report, Alarme bei Handlungsbedarf) sind noch geplant.",
  },
  basic: {
    text: "Grundeinstellungen (App-Name, Standard-Theme, Zeitzone) folgen später.",
  },
};

function isSubgroup(entry: NavEntry): entry is Subgroup {
  return "children" in entry;
}

function sectionFromHash(hash: string): Section {
  const v = hash.replace(/^#/, "");
  return v in TITLES ? (v as Section) : "users";
}

export function SettingsPage() {
  const [active, setActive] = useState<Section>(() =>
    typeof window !== "undefined" ? sectionFromHash(window.location.hash) : "users",
  );
  const [open, setOpen] = useState<Record<string, boolean>>({ "Benutzer & Zugang": true });

  useEffect(() => {
    const sync = () => setActive(sectionFromHash(window.location.hash));
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);

  const select = (id: Section) => {
    window.location.hash = id;
    setActive(id);
  };

  const toggle = (label: string) => setOpen((o) => ({ ...o, [label]: !o[label] }));

  return (
    <div className="settings-page">
      <aside className="settings-nav">
        {GROUPS.map((g) => (
          <div key={g.label} className="nav-group">
            <div className="nav-group-label">{g.label}</div>
            {g.items.map((entry) =>
              isSubgroup(entry) ? (
                <div key={entry.label}>
                  <button
                    type="button"
                    className={`nav-item submenu${entry.children.some((c) => c.id === active) ? " active" : ""}`}
                    onClick={() => toggle(entry.label)}
                    aria-expanded={!!open[entry.label]}
                  >
                    <span>{entry.label}</span>
                    <span className={`chevron${open[entry.label] ? " open" : ""}`}>⌄</span>
                  </button>
                  {open[entry.label] && (
                    <div className="nav-sub">
                      {entry.children.map((leaf) => (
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
                  key={entry.id}
                  type="button"
                  className={`nav-item${active === entry.id ? " active" : ""}`}
                  onClick={() => select(entry.id)}
                >
                  {entry.label}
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

        {active === "users" && <UsersSection />}
        {active === "teams" && <TeamsSection />}
        {active !== "users" && active !== "teams" && PLACEHOLDERS[active] && (
          <PlaceholderSection title={TITLES[active]} text={PLACEHOLDERS[active]!.text} />
        )}
      </main>
    </div>
  );
}
