import { redirect } from "next/navigation";
import Link from "next/link";
import { getUser } from "@/lib/auth";
import { isAdmin } from "@/lib/roles";
import { loadBrand } from "@/lib/brand";
import { SettingsPage } from "@/components/settings/SettingsPage";

export const dynamic = "force-dynamic";

export default async function Settings() {
  const user = await getUser();
  if (!user) redirect("/api/auth/login");

  if (!isAdmin(user.role)) {
    return (
      <div className="center">
        <div className="card">
          <h3>Kein Zugriff</h3>
          <p>Die Einstellungen sind nur für Admin-Benutzer*innen freigegeben.</p>
          <Link className="btn" href="/">
            Zurück zur Übersicht
          </Link>
        </div>
      </div>
    );
  }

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
          Zurück zur Übersicht
        </Link>
        <div className="settings-title-row">
          <h1 className="settings-title">Einstellungen</h1>
        </div>
      </div>
      <SettingsPage brandName={(await loadBrand()).name} brandRepoUrl={(await loadBrand()).repoUrl} />
    </main>
  );
}
