"use client";

import { useTranslations } from "next-intl";
import { LocaleSwitcher } from "@/components/LocaleSwitcher";

/** Per-user settings (currently just the language choice). */
export function UserSettingsSection() {
  const t = useTranslations("settings.user");
  return (
    <div className="admin-card">
      <div className="card-title">{t("language")}</div>
      <p className="hint-text">{t("languageHint")}</p>
      <LocaleSwitcher />
    </div>
  );
}
