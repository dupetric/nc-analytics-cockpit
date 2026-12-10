import { getTranslations } from "next-intl/server";
import { CockpitMark } from "@/components/CockpitMark";
import { loadBrand } from "@/lib/brand";

export default async function Denied({ searchParams }: { searchParams: Promise<{ reason?: string }> }) {
  const { reason } = await searchParams;
  const [t, brand] = await Promise.all([getTranslations("auth"), loadBrand()]);
  const { title, text } =
    reason === "logout"
      ? { title: t("logoutTitle"), text: t("logoutText") }
      : reason === "login"
        ? { title: t("loginFailedTitle"), text: t("loginFailedText") }
        : { title: t("deniedTitle"), text: t("deniedText") };

  return (
    <div className="center">
      <div className="card">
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
        <h1>{title}</h1>
        <p>{text}</p>
        {reason && (
          <a className="btn primary" href="/api/auth/login">
            {t("retry")}
          </a>
        )}
      </div>
    </div>
  );
}
