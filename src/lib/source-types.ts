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

/** Daten-Import-Zeitplan (Häufigkeit) einer Quelle. */
export const SOURCE_SCHEDULE_MODES = ["hourly", "daily", "manual", "cron"] as const;
export type SourceScheduleMode = (typeof SOURCE_SCHEDULE_MODES)[number];

export type SourceSchedule = {
  mode: SourceScheduleMode;
  /** Nur bei mode "daily": Uhrzeit "HH:MM" (24 h). */
  time?: string;
  /** Nur bei mode "cron": Cron-Ausdruck (5 Felder). */
  cron?: string;
};

export const DEFAULT_SOURCE_SCHEDULE: SourceSchedule = { mode: "manual" };

/** config-Struktur einer Quelle (Step 1–3 des Einstellungsdialogs). */
export type SourceConfig = {
  connection?: { baseUrl?: string; token?: string; username?: string; password?: string };
  /** Optionales JavaScript – wird serverseitig beim Anbinden ausgeführt (entwicklungs-/adminseitig). */
  script?: string;
  /** Data-Mapping-Zeilen (Step 3). */
  mapping?: SourceMapping[];
  /** Cube (Cube-ID) den diese Quelle mit Fakten beliefert (z. B. "tickets"). */
  cube?: string;
  /** Wie oft die Quelle importiert werden soll (Sammler). */
  schedule?: SourceSchedule;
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
