"use client";

import { useTranslations } from "next-intl";

type Props = { brandName?: string; repoUrl?: string };

export function AboutSection({ brandName, repoUrl }: Props) {
  const t = useTranslations("settings.about");
  return (
    <section className="settings-section">
      <div className="admin-card">
        <div className="card-title">{brandName ?? "Analytics Cockpit"}</div>
        <p className="hint-text">{t("text")}</p>
        {repoUrl && (
          <p className="hint-text">
            <a href={repoUrl}>{t("repository")}</a> · <a href={`${repoUrl}/issues`}>{t("issues")}</a>
          </p>
        )}
      </div>
    </section>
  );
}
