import { getLocale, getTranslations } from "next-intl/server";
import { BrandMark } from "@/components/BrandMark";
import { loadBrand } from "@/lib/brand";

export const dynamic = "force-dynamic";

export default async function Denied({ searchParams }: { searchParams: Promise<{ reason?: string }> }) {
  const { reason } = await searchParams;
  const [t, locale, brand] = await Promise.all([getTranslations("auth"), getLocale(), loadBrand()]);
  const { title, text } =
    reason === "logout"
      ? { title: t("logoutTitle"), text: t("logoutText") }
      : reason === "login"
        ? { title: t("loginFailedTitle"), text: t("loginFailedText") }
        : { title: t("deniedTitle"), text: t("deniedText") };

  const isEn = locale === "en";
  const supportLabel = t.has("support") ? t("support") : "Support";
  const imprintLabel = t.has("imprint") ? t("imprint") : isEn ? "Imprint" : "Impressum";
  const privacyLabel = t.has("privacy") ? t("privacy") : isEn ? "Privacy" : "Datenschutz";
  const hasLinks = Boolean(brand.supportUrl || brand.supportEmail || brand.imprintUrl || brand.privacyUrl);
  const hasFooter = hasLinks || Boolean(brand.copyright);

  return (
    <div className="center">
      <div className="card">
        <div className="login-brand">
          <BrandMark logo={brand.logo} />
          <span>{brand.name}</span>
        </div>
        <h1>{title}</h1>
        <p>{text}</p>
        {reason && (
          <a className="btn primary" href="/api/auth/login">
            {t("retry")}
          </a>
        )}
        {hasFooter && (
          <footer
            className="about-copyright"
            style={{
              width: "100%",
              marginTop: "8px",
              paddingTop: "12px",
              borderTop: "1px solid var(--line)",
              display: "flex",
              flexDirection: "column",
              gap: "6px",
            }}
          >
            {hasLinks && (
              <div style={{ display: "flex", flexWrap: "wrap", gap: "8px 14px" }}>
                {brand.supportUrl && (
                  <a className="linkbtn" href={brand.supportUrl} target="_blank" rel="noreferrer">
                    {supportLabel}
                  </a>
                )}
                {brand.supportEmail && (
                  <a className="linkbtn" href={`mailto:${brand.supportEmail}`}>
                    {brand.supportEmail}
                  </a>
                )}
                {brand.imprintUrl && (
                  <a className="linkbtn" href={brand.imprintUrl} target="_blank" rel="noreferrer">
                    {imprintLabel}
                  </a>
                )}
                {brand.privacyUrl && (
                  <a className="linkbtn" href={brand.privacyUrl} target="_blank" rel="noreferrer">
                    {privacyLabel}
                  </a>
                )}
              </div>
            )}
            {brand.copyright && <span>{brand.copyright}</span>}
          </footer>
        )}
      </div>
    </div>
  );
}
