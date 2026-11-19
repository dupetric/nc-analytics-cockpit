"use client";

import { useTranslations } from "next-intl";

type Props = { title: string; text: string; repoUrl?: string };

export function PlaceholderSection({ title, text, repoUrl }: Props) {
  const t = useTranslations("settings");
  return (
    <section className="settings-section">
      <div className="admin-card">
        <div className="card-title">{title}</div>
        <p className="hint-text">{text}</p>
        {repoUrl && (
          <p className="hint-text">
            <a href={`${repoUrl}/issues/7`}>{t("placeholders.seeIssue")}</a>
          </p>
        )}
      </div>
    </section>
  );
}
