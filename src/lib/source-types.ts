/** Client-sichere Konstanten für Datenquellen (kein db/pool – Settings-Komponenten). */
export const SOURCE_KINDS = ["tidi", "api", "mcp", "jira", "excel", "csv"] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

/** Bekannte Cube-IDs, die eine Quelle mit Fakten beliefern kann (siehe src/lib/cube/cubes.ts). */
export const SOURCE_CUBE_IDS = ["tickets", "eingang", "mitarbeiter"] as const;
export type SourceCubeId = (typeof SOURCE_CUBE_IDS)[number];

/** Data-Mapping-Zeile (Step 3 des Einstellungsdialogs). */
export type SourceMapping = {
  from: string;
  to: string;
  type?: string;
};

/** config-Struktur einer Quelle (Step 1–3 des Einstellungsdialogs). */
export type SourceConfig = {
  connection?: { baseUrl?: string; token?: string; username?: string; password?: string };
  /** Optionales JavaScript – wird serverseitig beim Anbinden ausgeführt (entwicklungs-/adminseitig). */
  script?: string;
  /** Data-Mapping-Zeilen (Step 3). */
  mapping?: SourceMapping[];
  /** Cube (Cube-ID) den diese Quelle mit Fakten beliefert (z. B. "tickets"). */
  cube?: string;
};

export type DataSource = {
  id: number;
  key: string;
  name: string;
  kind: SourceKind;
  config: SourceConfig;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
};
