"use client";

import { useTranslations } from "next-intl";
import type { Role } from "@/lib/roles";
import { isTeam, TEAM_LABEL } from "@/lib/teams";

export type SettingsViewer = {
  name: string;
  email?: string;
  role: Role;
  memberships: { team: string; teamName?: string; role: Role }[];
  authSource: "local" | "sso";
};

function teamDisplayName(team: string, teamName?: string): string {
  if (teamName) return teamName;
  if (isTeam(team)) return TEAM_LABEL[team];
  return team;
}

/** Personal account overview (read-only from the active session). */
export function ProfileSection({ viewer }: { viewer: SettingsViewer }) {
  const t = useTranslations("settings.profile");
  const isAdmin = viewer.role === "admin";

  return (
    <section className="settings-section">
      <div className="admin-card">
        <div className="settings-card-head">
          <div className="card-title">{t("accountTitle")}</div>
          <span className={`pill-tag${isAdmin ? " brand" : ""}`}>{t(`roles.${viewer.role}`)}</span>
        </div>
        <dl className="settings-kv">
          <div className="settings-kv-row">
            <dt>{t("name")}</dt>
            <dd>{viewer.name || "–"}</dd>
          </div>
          <div className="settings-kv-row">
            <dt>{t("email")}</dt>
            <dd>{viewer.email || "–"}</dd>
          </div>
          <div className="settings-kv-row">
            <dt>{t("authSource")}</dt>
            <dd>{t(`authSources.${viewer.authSource}`)}</dd>
          </div>
          <div className="settings-kv-row">
            <dt>{t("globalRole")}</dt>
            <dd>{t(`roles.${viewer.role}`)}</dd>
          </div>
        </dl>
        <p className="hint-text">{t(`managedHint.${viewer.authSource}`)}</p>
      </div>

      <div className="admin-card">
        <div className="card-title">{t("teamsTitle")}</div>
        {isAdmin && viewer.memberships.length === 0 ? (
          <p className="hint-text">{t("adminAllTeams")}</p>
        ) : viewer.memberships.length === 0 ? (
          <p className="empty-text">{t("noTeams")}</p>
        ) : (
          <div className="settings-chip-list">
            {viewer.memberships.map((m) => (
              <span key={m.team} className="chip on">
                {teamDisplayName(m.team, m.teamName)} · {t(`roles.${m.role}`)}
              </span>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
