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
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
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
  compact,
}: {
  cubeId: string;
  cubeLabel: string;
  refreshing: boolean;
  onRefresh: () => void;
  /** compact: Zellen-Variante für die Admin-Tabelle (ohne Titel-Block). */
  compact?: boolean;
}) {
  const t = useTranslations("settings.sources");
  const actions = (
    <>
      <Link href={`/data/${cubeId}`} title={t("openMapping")}>
        {t("openMapping")}
      </Link>
      <button type="button" className="btn small" disabled={refreshing} onClick={onRefresh}>
        {refreshing ? t("refreshing") : t("refresh")}
      </button>
    </>
  );
  if (compact) {
    return (
      <span style={{ display: "inline-flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
        <span>{cubeLabel}</span>
        {actions}
      </span>
    );
  }
  return (
    <div style={{ border: "1px solid var(--line)", borderRadius: 10, padding: "10px 12px", display: "flex", flexDirection: "column", gap: 8 }}>
      <span className="field-label">{t("linkedArea")}</span>
      <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
        <span style={{ fontWeight: 600 }}>{cubeLabel}</span>
        {actions}
      </div>
    </div>
  );
}
