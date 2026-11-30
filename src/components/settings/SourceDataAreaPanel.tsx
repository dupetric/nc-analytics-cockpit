"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";

export type ApiAreaMode = "A" | "B";

/**
 * Gemeinsame Bausteine für den API-Cube-Flow (WG2):
 * - ApiAreaChoice: Auswahl (A) „Neuen Cube anlegen“ / (B) „Vorhandenen
 *   Cube beliefern“ mit Namensfeld für (A) – wird im Wizard (Mapping-Schritt)
 *   und im Edit-Dialog (Step 3) verwendet.
 * - LinkedDataArea: verknüpfter Cube mit „Mapping öffnen“ (→ /data/{id})
 *   und „Aktualisieren“ (POST /api/data/cubes/{id}/refresh) – Edit-Dialog
 *   (Panel) und Quellen-Tabelle (kompakt).
 *
 * Alle Texte ausschließlich über settings.sources.* in messages/ (de + en).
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
          <div className="field-row">
            <label className="field-label">{w("apiAreaName")}</label>
            <input className="field-input" value={areaName} maxLength={80} onChange={(e) => onAreaName(e.target.value)} />
          </div>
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
