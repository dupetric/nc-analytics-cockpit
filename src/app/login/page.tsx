import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { CockpitMark } from "@/components/CockpitMark";
import { getConfig } from "@/lib/config";
import { getUser } from "@/lib/auth";
import { loadBrand } from "@/lib/brand";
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

  const [t, brand] = await Promise.all([getTranslations("auth.login"), loadBrand()]);

  return (
    <div className="login-page">
      <form method="post" action="/api/auth/login/local" className="login-form">
        {/* Shown only by designs that display the brand mark on standalone auth pages (globals.css) */}
        <div className="login-brand">
          {brand.logo === "/logo.svg" ? (
            <CockpitMark className="brand-mark brand-mark-anexia" />
          ) : (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={brand.logo} alt="" className="login-brand-logo" />
          )}
          <span>{brand.name}</span>
        </div>
        <h1>{t("title")}</h1>
        <input type="hidden" name="returnTo" value={target} />
        <label>
          {t("username")}
          <input type="text" name="username" autoComplete="username" required autoFocus />
        </label>
        <label>
          {t("password")}
          <input type="password" name="password" autoComplete="current-password" required />
        </label>
        <button type="submit" className="primary">
          {t("submit")}
        </button>
        {error === "1" && <p className="error" role="alert">{t("invalid")}</p>}
      </form>
    </div>
  );
}
