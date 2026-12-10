"use client";

import { useTranslations } from "next-intl";

type CurrentValue = { label: string; value: string };

type Action =
  | { label: string; onClick: () => void; href?: undefined }
  | { label: string; href: string; onClick?: undefined };

type Props = {
  title: string;
  text: string;
  items?: string[];
  currentValues?: CurrentValue[];
  action?: Action;
  repoUrl?: string;
};

export function PlaceholderSection({ title, text, items, currentValues, action, repoUrl }: Props) {
  const t = useTranslations("settings");
  return (
    <section className="settings-section">
      <div className="admin-card">
        <div className="settings-card-head">
          <div className="card-title">{title}</div>
          <span className="pill-tag">{t("comingSoon")}</span>
        </div>
        <p className="hint-text">{text}</p>

        {currentValues && currentValues.length > 0 && (
          <dl className="settings-kv">
            {currentValues.map((row) => (
              <div key={row.label} className="settings-kv-row">
                <dt>{row.label}</dt>
                <dd>{row.value}</dd>
              </div>
            ))}
          </dl>
        )}

        {items && items.length > 0 && (
          <ul className="settings-plan-list">
            {items.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        )}

        {action && (
          <div className="field-actions">
            {action.href ? (
              <a className="btn small" href={action.href}>
                {action.label}
              </a>
            ) : (
              <button type="button" className="btn small" onClick={action.onClick}>
                {action.label}
              </button>
            )}
          </div>
        )}

        {repoUrl && (
          <p className="hint-text">
            <a href={`${repoUrl}/issues/7`} target="_blank" rel="noreferrer">
              {t("placeholders.seeIssue")}
            </a>
          </p>
        )}
      </div>
    </section>
  );
}
