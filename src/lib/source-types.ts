/** Client-sichere Konstanten für Datenquellen (kein db/pool – Settings-Komponenten). */
export const SOURCE_KINDS = ["tidi", "api", "mcp", "jira", "excel", "csv"] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

/** Data-Mapping-Zeile (Step 3 des Einstellungsdialogs). */
export type SourceMapping = {
  from: string;
  to: string;
  type?: string;
};

/** config-Struktur einer Quelle (Step 1–3 des Einstellungsdialogs). */
export type SourceConfig = {
  connection?: { baseUrl?: string; token?: string; username?: string; password?: string };
  script?: string;
  mapping?: SourceMapping[];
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
