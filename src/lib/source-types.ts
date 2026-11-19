/** Client-sichere Konstanten für Datenquellen (kein db/pool – Settings-Komponenten). */
export const SOURCE_KINDS = ["tidi", "api", "mcp", "jira", "import", "custom"] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

export type DataSource = {
  id: number;
  key: string;
  name: string;
  kind: SourceKind;
  config: Record<string, unknown>;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
};
