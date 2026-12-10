"use client";

import { useTranslations } from "next-intl";
import type { SettingsFetchError } from "./api";

/**
 * Friendly load-error banner for settings sections: states what failed, a
 * likely cause (server unreachable / no database), an optional compact HTTP
 * status code, and a retry action.
 */
export function SettingsLoadError({
  error,
  onRetry,
  retrying = false,
}: {
  error: SettingsFetchError;
  onRetry: () => void;
  retrying?: boolean;
}) {
  const t = useTranslations("settings.loadError");
  const detail = error.status ? `HTTP ${error.status}` : null;

  return (
    <div className="settings-alert error settings-alert-rich" role="alert">
      <div className="settings-alert-body">
        <p className="settings-alert-title">{t("title")}</p>
        <p className="settings-alert-desc">
          {t("reason")}
          {detail && <span className="settings-alert-meta">({detail})</span>}
        </p>
      </div>
      <div className="settings-alert-actions">
        <button type="button" className="btn small" disabled={retrying} onClick={onRetry}>
          {t("retry")}
        </button>
      </div>
    </div>
  );
}
