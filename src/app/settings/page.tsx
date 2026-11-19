import { redirect } from "next/navigation";
import Link from "next/link";
import { getUser } from "@/lib/auth";
import { isAdmin } from "@/lib/roles";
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
    <>
      <div className="settings-bar">
        <Link className="back-btn" href="/">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M15 6l-6 6 6 6" />
          </svg>
          Zurück zur Übersicht
        </Link>
        <form method="post" action="/api/auth/logout">
          <button className="linkbtn" type="submit">
            Abmelden
          </button>
        </form>
      </div>
      <SettingsPage />
    </>
  );
}
