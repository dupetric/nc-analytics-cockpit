import { getTranslations } from "next-intl/server";

export default async function Denied({ searchParams }: { searchParams: Promise<{ reason?: string }> }) {
  const { reason } = await searchParams;
  const t = await getTranslations("auth");
  const { title, text } =
    reason === "logout"
      ? { title: t("logoutTitle"), text: t("logoutText") }
      : reason === "login"
        ? { title: t("loginFailedTitle"), text: t("loginFailedText") }
        : { title: t("deniedTitle"), text: t("deniedText") };

  return (
    <div className="center">
      <div className="card">
        <h3>{title}</h3>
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
