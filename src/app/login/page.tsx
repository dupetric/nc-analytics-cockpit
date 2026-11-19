import { redirect } from "next/navigation";
import { getConfig } from "@/lib/config";
import { getUser } from "@/lib/auth";
import { safeReturnTo } from "@/lib/session";

export const dynamic = "force-dynamic";

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ returnTo?: string; error?: string }>;
}) {
  const cfg = getConfig();
  const { returnTo, error } = await searchParams;
  const target = safeReturnTo(returnTo);

  // Only reachable in AUTH_MODE=local. Already signed in? Straight home.
  if (cfg.AUTH_MODE !== "local") redirect("/");
  if (await getUser()) redirect(target);

  return (
    <div className="center">
      <div className="card login-card">
        <h3>Anmelden</h3>
        <p>Der einfache Login gehört nur für ausgewählte Personen. Bitte melde dich an.</p>
        {error === "1" && <p className="login-error">Benutzername oder Passwort ist falsch. Versuche es erneut.</p>}
        <form method="post" action="/api/auth/login/local" className="login-form">
          <input type="hidden" name="returnTo" value={target} />
          <label>
            Benutzername
            <input type="text" name="username" autoComplete="username" required autoFocus />
          </label>
          <label>
            Passwort
            <input type="password" name="password" autoComplete="current-password" required />
          </label>
          <button className="btn" type="submit">
            Anmelden
          </button>
        </form>
      </div>
    </div>
  );
}
