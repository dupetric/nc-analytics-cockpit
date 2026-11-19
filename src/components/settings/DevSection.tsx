"use client";

import { useTranslations } from "next-intl";

export function DevSection() {
  const t = useTranslations("settings.dev");
  return (
    <section className="settings-section">
      <div className="admin-card">
        <div className="card-title">{t("apiTitle")}</div>
        <p className="hint-text">{t("apiText")}</p>
        <div className="field-actions">
          <a className="btn primary" href="/api/v1/docs" target="_blank" rel="noreferrer">
            {t("swagger")}
          </a>
          <a className="btn" href="/api/v1/openapi.json" target="_blank" rel="noreferrer">
            {t("spec")}
          </a>
        </div>
      </div>

      <div className="admin-card">
        <div className="card-title">{t("mcpTitle")}</div>
        <p className="hint-text">{t("mcpText")}</p>
      </div>
    </section>
  );
}
