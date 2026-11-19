"use client";

import { useEffect, useState } from "react";
import { UsersSection } from "./UsersSection";
import { TeamsSection } from "./TeamsSection";
import { PlaceholderSection } from "./PlaceholderSection";

type Section = "users" | "teams" | "audit" | "ai" | "backup" | "notifications" | "basic";

const GROUPS: { label: string; items: { id: Section; label: string }[] }[] = [
  {
    label: "Verwaltung",
    items: [
      { id: "users", label: "Benutzer" },
      { id: "teams", label: "Teams & Subteams" },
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

function sectionFromHash(hash: string): Section {
  const v = hash.replace(/^#/, "");
  return v in TITLES ? (v as Section) : "users";
}

export function SettingsPage() {
  const [active, setActive] = useState<Section>(() =>
    typeof window !== "undefined" ? sectionFromHash(window.location.hash) : "users",
  );

  useEffect(() => {
    const sync = () => setActive(sectionFromHash(window.location.hash));
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);

  const select = (id: Section) => {
    window.location.hash = id;
    setActive(id);
  };

  return (
    <div className="settings-page">
      <aside className="settings-nav">
        {GROUPS.map((g) => (
          <div key={g.label} className="nav-group">
            <div className="nav-group-label">{g.label}</div>
            {g.items.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`nav-item${active === item.id ? " active" : ""}`}
                onClick={() => select(item.id)}
              >
                {item.label}
              </button>
            ))}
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
