"use client";

import { useTranslations } from "next-intl";
import {
  SOURCE_SCHEDULE_MODES,
  type SourceSchedule,
  type SourceScheduleMode,
} from "@/lib/source-types";

/**
 * Editor für den Import-Zeitplan einer Datenquelle (Einmal pro Stunde / Einmal
 * am Tag mit Uhrzeit / Nur manuell / Cron) im Tab „Zeitplan“ der
 * Einstellungsseite einer Quelle (SourceSettings).
 */
export function SourceScheduleEditor({
  value,
  onChange,
}: {
  value: SourceSchedule;
  onChange: (s: SourceSchedule) => void;
}) {
  const t = useTranslations("settings.sources.schedule");

  const setMode = (mode: SourceScheduleMode) => onChange({ ...value, mode });

  return (
    <div className="schedule-editor">
      <div className="schedule-modes">
        {SOURCE_SCHEDULE_MODES.map((m) => (
          <label key={m} className={`schedule-mode${value.mode === m ? " on" : ""}`}>
            <input
              type="radio"
              name="source-schedule-mode"
              value={m}
              checked={value.mode === m}
              onChange={() => setMode(m)}
            />
            <span>{t(`modes.${m}`)}</span>
          </label>
        ))}
      </div>

      {value.mode === "daily" && (
        <div className="field-row">
          <label className="field-label">{t("timeLabel")}</label>
          <input
            className="field-input mono"
            type="time"
            value={value.time ?? "08:00"}
            onChange={(e) => onChange({ ...value, time: e.target.value || "08:00" })}
          />
        </div>
      )}

      {value.mode === "cron" && (
        <div className="field-row">
          <label className="field-label">{t("cronLabel")}</label>
          <input
            className="field-input mono"
            value={value.cron ?? ""}
            placeholder="0 8 * * *"
            onChange={(e) => onChange({ ...value, cron: e.target.value })}
          />
          <p className="hint-text">{t("cronHint")}</p>
        </div>
      )}

      <p className="hint-text">{t(`hints.${value.mode}`)}</p>
    </div>
  );
}
