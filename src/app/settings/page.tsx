import { redirect } from "next/navigation";
import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { getUser } from "@/lib/auth";
import { isDatabaseConfigured, query } from "@/lib/db/pool";
import { isAdmin } from "@/lib/roles";
import { loadBrand } from "@/lib/brand";
import { SettingsPage } from "@/components/settings/SettingsPage";
// Styles for the embedded data-sources table (.sd-sources)
import "../(analyze)/data/data.css";

export const dynamic = "force-dynamic";

async function loadTeamNames(keys: readonly string[]): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  if (keys.length === 0 || !isDatabaseConfigured()) return names;
  try {
    const rows = await query<{ key: string; name: string }>(
      `SELECT key, name FROM teams WHERE key = ANY($1)`,
      [[...keys]],
    );
    for (const row of rows) {
      const trimmed = row.name?.trim();
      if (trimmed) names.set(row.key, trimmed);
    }
  } catch {
    // Database unavailable – ProfileSection falls back to built-in TEAM_LABEL.
  }
  return names;
}

export default async function Settings() {
  const user = await getUser();
  if (!user) redirect("/api/auth/login");

  const membershipKeys = [...new Set(user.memberships.map((m) => m.team))];
  const [t, brand, teamNames] = await Promise.all([
    getTranslations("settings"),
    loadBrand(),
    loadTeamNames(membershipKeys),
  ]);
  const viewer = {
    name: user.name,
    email: user.email,
    role: user.role,
    memberships: user.memberships.map((m) => ({
      team: m.team,
      teamName: teamNames.get(m.team),
      role: m.role,
    })),
    authSource: (user.db ? "local" : "sso") as "local" | "sso",
  };

  return (
    <main className="settings-shell">
      <div className="settings-head">
        <Link className="back-link" href="/">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <polyline
              points="15 4 8 12 15 20"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          {t("backToDashboard")}
        </Link>
        <div className="settings-title-row">
          <h1 className="settings-title">{t("title")}</h1>
        </div>
      </div>
      <SettingsPage
        isAdmin={isAdmin(user.role)}
        viewer={viewer}
        brandName={brand.name}
        brandLogo={brand.logo}
        brandRepoUrl={brand.repoUrl}
      />
    </main>
  );
}
