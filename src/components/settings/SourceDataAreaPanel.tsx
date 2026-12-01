"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";

export type ApiAreaMode = "A" | "B";

/**
 * Building blocks of the Data Mapping tab of the source settings (SourceSettings):
 * - ApiAreaChoice: (A) "Neuen Cube anlegen" / (B) "Vorhandenen Cube beliefern",
 *   with the cube name for (A). The cube is created when the settings are saved.
 * - LinkedDataArea: the cube this source already feeds, as a link to its mapping
 *   (/data/{id}), plus Import (POST /api/data/cubes/{id}/refresh).
 */
export function ApiAreaChoice({
  mode,
  onMode,
  areaName,
  onAreaName,
  action,
}: {
  mode: ApiAreaMode;
  onMode: (m: ApiAreaMode) => void;
  areaName: string;
  onAreaName: (v: string) => void;
  /** Optionale Aktion unter dem Namensfeld (z. B. „Cube anlegen“ im Dialog). */
  action?: React.ReactNode;
}) {
  const t = useTranslations("settings.sources");
  const w = (k: string) => t(`wizard.${k}`);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div className="field-row">
        <span className="field-label">{w("apiChoiceTitle")}</span>
        <div className="source-type-grid" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))" }}>
          <button type="button" className={`source-type-card${mode === "A" ? " on" : ""}`} onClick={() => onMode("A")}>
            <span>{w("apiChoiceA")}</span>
            <p className="hint-text">{w("apiChoiceAHint")}</p>
          </button>
          <button type="button" className={`source-type-card${mode === "B" ? " on" : ""}`} onClick={() => onMode("B")}>
            <span>{w("apiChoiceB")}</span>
            <p className="hint-text">{w("apiChoiceBHint")}</p>
          </button>
        </div>
      </div>
      {mode === "A" && (
        <div className="field-stack">
          <label className="field-row">
            <span className="field-label">{w("apiAreaName")}</span>
            <input className="field-input" value={areaName} maxLength={80} onChange={(e) => onAreaName(e.target.value)} />
          </label>
          <p className="hint-text">{w("apiAreaNameHint")}</p>
          {action}
        </div>
      )}
    </div>
  );
}

export function LinkedDataArea({
  cubeId,
  cubeLabel,
  refreshing,
  onRefresh,
}: {
  cubeId: string;
  cubeLabel: string;
  refreshing: boolean;
  onRefresh: () => void;
}) {
  const t = useTranslations("settings.sources");
  return (
    <div className="linked-cube">
      <span className="field-label">{t("linkedArea")}</span>
      <div className="linked-cube-row">
        <Link className="linked-cube-name" href={`/data/${cubeId}`} title={t("openMapping")}>
          {cubeLabel}
        </Link>
        <button type="button" className="btn small" disabled={refreshing} onClick={onRefresh}>
          {refreshing ? "Importiert …" : "Import"}
        </button>
      </div>
    </div>
  );
}
