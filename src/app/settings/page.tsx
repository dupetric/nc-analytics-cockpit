import { redirect } from "next/navigation";
import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { getUser } from "@/lib/auth";
import { isAdmin } from "@/lib/roles";
import { loadBrand } from "@/lib/brand";
import { SettingsPage } from "@/components/settings/SettingsPage";

export const dynamic = "force-dynamic";

export default async function Settings() {
  const user = await getUser();
  if (!user) redirect("/api/auth/login");

  const t = await getTranslations("settings");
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
      <SettingsPage isAdmin={isAdmin(user.role)} brandName={(await loadBrand()).name} brandLogo={(await loadBrand()).logo} brandRepoUrl={(await loadBrand()).repoUrl} />
    </main>
  );
}
