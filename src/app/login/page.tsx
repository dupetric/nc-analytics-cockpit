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
    <div className="login-page">
      <form method="post" action="/api/auth/login/local" className="login-form">
        <h1>Anmelden</h1>
        <input type="hidden" name="returnTo" value={target} />
        <label>
          Benutzername
          <input type="text" name="username" autoComplete="username" required autoFocus />
        </label>
        <label>
          Passwort
          <input type="password" name="password" autoComplete="current-password" required />
        </label>
        <button type="submit" className="primary">
          Anmelden
        </button>
        {error === "1" && <p className="error">Benutzername oder Passwort ist falsch. Versuche es erneut.</p>}
      </form>
    </div>
  );
}
