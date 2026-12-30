/** Client-sichere Konstanten für Datenquellen (kein db/pool – Settings-Komponenten). */
export const SOURCE_KINDS = ["tidi", "api", "mcp", "jira", "excel", "csv", "sql", "db"] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

/** Quellentypen, die über CubePicker & MappingEditor direkt einen Cube (ClickHouse) beliefern können. */
export function isCubeFeedableSourceKind(kind: SourceKind): boolean {
  return (
    kind === "api" ||
    kind === "mcp" ||
    kind === "jira" ||
    kind === "excel" ||
    kind === "csv" ||
    kind === "sql" ||
    kind === "db"
  );
}

/** Unterstützte externe SQL-Datenbankdialekte für `kind: "db"`. */
export type DbDialect = "postgres" | "clickhouse";

/** Direkte externe SQL-Datenbankverbindung (`kind: "db"`). */
export type DbSourceConfig = {
  dialect: DbDialect;
  host: string;
  port?: number;
  database: string;
  username?: string;
  password?: string;
  ssl?: boolean;
  /** Schreibgeschützte SELECT- oder WITH-Abfrage (validiert durch `validateSqlQuery` + Dialekt-Guard). */
  sql: string;
  /** Optionales Zeilenlimit pro Abfrage (im Preview- und Sync-Modus gedeckelt). */
  maxRows?: number;
};

/** Hybrid-Aktualisierungsmodus für MCP-Quellen: deterministisches Rezept oder erneuter LLM-Prompt. */
export const MCP_REFRESH_MODES = ["recipe", "llm"] as const;
export type McpRefreshMode = (typeof MCP_REFRESH_MODES)[number];

/** Ein protokollierter MCP-Tool-Aufruf während Test oder Extraktion. */
export type McpToolTraceEntry = {
  tool: string;
  args: Record<string, unknown>;
  ms: number;
  rowCount?: number;
  error?: string;
};

/** Ein deterministisch wiederholbarer Tool-Aufruf in einem MCP-Extraktionsrezept. */
export type McpRecipeStep = {
  tool: string;
  /** Argumente für das MCP-Tool; String-Werte dürfen `{{today}}`, `{{today-Nd}}`, `{{today+Nd}}` enthalten. */
  args: Record<string, unknown>;
  /** Optionaler Dot-Pfad innerhalb der JSON-Tool-Antwort zum Zeilen-Array. */
  dataPath?: string;
};

/** Gespeichertes Extraktionsrezept für schnelle, deterministische Aktualisierungen ohne erneuten LLM-Aufruf. */
export type McpExtractionRecipe = {
  steps: McpRecipeStep[];
  /** Optionale Spalten-Zuordnung (`zielSpalte -> quellDotPfad`). */
  columnMap?: Record<string, string>;
  /** ISO-Zeitstempel der Rezept-Erstellung durch das LLM. */
  generatedAt: string;
  /** Der Prompt, aus dem dieses Rezept abgeleitet wurde. */
  prompt: string;
};

/** Prompt-gesteuerte MCP-Datenquellen-Konfiguration innerhalb von `SourceConnection`. */
export type McpSourceConfig = {
  /** Natürlichsprachliche Beschreibung, welche Daten und Spalten vom MCP-Server gezogen werden sollen. */
  prompt: string;
  /** Optionale explizite Allowlist lesender MCP-Toolnamen. Leer = automatischer Read-Only-Filter. */
  allowedTools?: string[];
  /** Maximale LLM-Tool-Schritte pro Lauf (Standard 8, max. 15). */
  maxSteps?: number;
  /** Hybrid-Aktualisierung: `"recipe"` spielt das gespeicherte Rezept ab; `"llm"` führt den Prompt neu aus. */
  refreshMode?: McpRefreshMode;
  /** Gespeichertes wiederholbares Rezept aus dem letzten LLM-Lauf / Verbindungstest. */
  recipe?: McpExtractionRecipe;
};

/** Metadaten eines vom MCP-Server entdeckten Tools (für die Admin-Auswahl in der UI). */
export type McpDiscoveredTool = {
  name: string;
  description: string;
  readOnly: boolean;
  blockedReason?: string;
};

/** Bekannte Cube-IDs, die eine Quelle mit Fakten beliefern kann (siehe src/lib/cube/cubes.ts). */
export const SOURCE_CUBE_IDS = ["tickets", "eingang", "mitarbeiter"] as const;
export type SourceCubeId = (typeof SOURCE_CUBE_IDS)[number];

/** Data-Mapping-Zeile (Tab „Data Mapping“ der Quellen-Einstellungen). */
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

/** Sections of the source settings page (`/data/sources/…?tab=`). */
export const SOURCE_TABS = ["connection", "script", "mapping", "schedule"] as const;
export type SourceTab = (typeof SOURCE_TABS)[number];

/** Authentifizierung einer API-Quelle. */
export type SourceAuthType = "none" | "apikey" | "bearer" | "basic" | "oauth2";

export type SourceAuth = {
  type: SourceAuthType;
  /** "apikey": Name des-Headers (Default "X-API-Key"). */
  headerName?: string;
  /** "apikey": Key als Query-Parameter statt Header (Name des Parameters). */
  paramName?: string;
  /** "apikey"/"bearer": der Key bzw. Token. */
  apiKey?: string;
  /** "basic": Benutzer + Passwort. */
  username?: string;
  password?: string;
  /** "oauth2" (Client Credentials): Token-Endpunkt + Client-ID/Secret. */
  tokenUrl?: string;
  clientId?: string;
  clientSecret?: string;
};

/** Key-Value-Zeile (Header, Query-Parameter). */
export type SourceKvRow = { name: string; value: string };

/**
 * Pagination wie bei eazyBI REST-Quellen: einmalig, Seiten-Parameter,
 * Offset+Limit, Nächste-URL (JSON-Pfad oder Link-Header) oder Cursor.
 */
export type SourcePaginationMode = "none" | "page" | "offset" | "nexturl" | "cursor";

export type SourcePagination = {
  mode: SourcePaginationMode;
  /** "page": Name des Seiten-Parameters (Default "page"). "cursor": Name des Cursor-Parameters (Default "cursor"). */
  param?: string;
  /** "offset": Name des Offset-Parameters (Default "offset"). */
  offsetParam?: string;
  /** "offset": Name des Limit-Parameters (Default "limit"). */
  limitParam?: string;
  /** "page"/"offset": Zeilen pro Seite (Default 100). */
  limit?: number;
  /** "nexturl"/"cursor": JSON-Pfad (Dot-Notation) zur nächsten URL bzw. zum nächsten Cursor-Wert. */
  path?: string;
};

/**
 * Verbindungs-Struktur einer Quelle. Die ersten vier Felder sind die Legacy-
 * Form alter Quellen (wird weiterhin vom Importer verstanden); der Rest ist
 * die professionelle Form, die der Assistent je nach Quellentyp erfragt.
 */
export type SourceConnection = {
  /* ── Legacy (kompatibel, wird bei Migration/Import weiter gelesen) ── */
  baseUrl?: string;
  token?: string;
  username?: string;
  password?: string;
  /* ── Professionelle Form ── */
  /** URL des Endpunkts (http(s)) oder lokale Datei unter public/. */
  url?: string;
  method?: "GET" | "POST";
  /** Datenformat des Endpunkts. */
  format?: "json" | "csv";
  /** JSON: Dot-Pfad zum Daten-Array (z. B. "data.issues"). Leer: Root-Array oder { rows: […] }. */
  dataPath?: string;
  auth?: SourceAuth;
  headers?: SourceKvRow[];
  params?: SourceKvRow[];
  /** Request-Body (JSON-Text) für POST. */
  body?: string;
  /** Seitenweise Laden (eazyBI-artig). */
  pagination?: SourcePagination;
  /** Timeout in ms (Default 10 000). */
  timeoutMs?: number;
  /** CSV-Optionen (Delimiter, Quote-Char, Kopfzeile vorhanden). */
  csv?: { delimiter?: string; quote?: string; header?: boolean };
  /** Excel-Optionen (Tabellenblatt, Kopfzeile vorhanden). */
  excel?: { sheet?: string; header?: boolean };
  /** Jira-Optionen (JQL-Filter, Felder, API-Version). */
  jira?: { jql?: string; fields?: string; maxResults?: number; apiVersion?: "3" | "2" };
  /** MCP-Datenquelle: Prompt, Tool-Allowlist, Hybrid-Modus & gespeichertes Extraktionsrezept. */
  mcp?: McpSourceConfig;
  /** ClickHouse SQL-Dataset: schreibgeschützte SELECT-Abfrage gegen die kuratierten Views. */
  sql?: string;
  /** Direkte externe SQL-Datenbankverbindung (PostgreSQL oder ClickHouse). */
  db?: DbSourceConfig;
};

export const SCHEMA_DRIFT_POLICIES = ["evolve", "warn", "strict"] as const;
export type SchemaDriftPolicy = (typeof SCHEMA_DRIFT_POLICIES)[number];

/** config-Struktur einer Quelle (alle Tabs der Quellen-Einstellungen). */
export type SourceConfig = {
  connection?: SourceConnection;
  /** Optionales JavaScript – wird serverseitig beim Anbinden ausgeführt (entwicklungs-/adminseitig). */
  script?: string;
  /** Data-Mapping-Zeilen (Step 3). */
  mapping?: SourceMapping[];
  /** Cube (Cube-ID) den diese Quelle mit Fakten beliefert (z. B. "tickets"). */
  cube?: string;
  /** Wie oft die Quelle importiert werden soll (Sammler). */
  schedule?: SourceSchedule;
  /** Verhalten bei Spaltenänderungen der Quelle: evolve (auto-erweitern), warn (Stopp bei fehlender gemappter Spalte), strict (Stopp bei jeder Änderung). */
  schemaPolicy?: SchemaDriftPolicy;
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

/** Eine flache Datensatz-Zeile (Feld → Wert) aus einem Verbindungstest. */
export type FetchedRow = Record<string, string>;

/** Ergebnis eines Verbindungstests (POST /api/admin/sources/test). */
export type SourceFetchResult = {
  ok: boolean;
  /** Menschlesbarer Fehler (nur bei ok=false). */
  error?: string;
  /** HTTP-Status (nur bei http(s)-Zielen). */
  status?: number;
  /** Verstrichene Zeit in ms. */
  ms?: number;
  /** Alle Zeilen (leer bei ok=false oder im Streaming-Modus mit onBatch). */
  rows?: FetchedRow[];
  /** Gesamtzahl gelesener Zeilen (auch gesetzt wenn via onBatch gestreamt). */
  rowCount?: number;
  /** Erkannte Feldnamen (in Reihenfolge des Auftritts). */
  fields?: string[];
  /** Erste Zeilen zur Vorschau (max. 5). */
  sample?: FetchedRow[];
  /** Zahl der geladenen Seiten (1 bei einmaligem Laden). */
  pages?: number;
  /** Nur MCP: protokollierte Tool-Aufrufe dieses Laufs. */
  toolCalls?: McpToolTraceEntry[];
  /** Nur MCP: wie die Zeilen extrahiert wurden (`recipe`, `llm_capture` oder `llm_json`). */
  extractionMode?: "recipe" | "llm_capture" | "llm_json";
  /** Nur MCP: vom LLM ermitteltes, deterministisch wiederholbares Extraktionsrezept. */
  recipe?: McpExtractionRecipe;
};
