import { getPool, isDatabaseConfigured, query } from "./db/pool";
import { decryptSourceConfig, encryptSourceConfig } from "./source-secrets";
import { fileCreateSource, fileListSources, fileDeleteSource, fileUpdateSource, type DataSourcePatch } from "./sources-file";
import { SOURCE_KINDS, type DataSource, type SourceConfig, type SourceKind } from "./source-types";

/*
 * Datenquellen-CRUD (Issue #5): generische Quellen-Verwaltung. TiDi ist nur
 * eine mögliche Quelle (kind "tidi"); weitere (api/mcp/jira/import/custom)
 * kommen über diese Oberfläche hinzu. Tabelle: data_sources (Migration 0001).
 *
 * Ohne konfigurierte Datenbank (isDatabaseConfigured() = false) greift der
 * Datei-Store (data/data-sources/{key}.json, sources-file.ts) – dieselben
 * deutschen Fehlermeldungen, kein Dual-Write.
 */

const SOURCE_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export type DataSourceInput = {
  key: string;
  name: string;
  kind: SourceKind;
  config?: Record<string, unknown>;
  enabled?: boolean;
};

function toSource(row: Record<string, unknown>): DataSource {
  return {
    id: Number(row.id),
    key: String(row.key),
    name: String(row.name),
    kind: (SOURCE_KINDS as readonly string[]).includes(String(row.kind)) ? (String(row.kind) as SourceKind) : "api",
    config: typeof row.config === "object" && row.config !== null ? decryptSourceConfig(row.config as SourceConfig) : {},
    enabled: Boolean(row.enabled),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export async function listSources(): Promise<DataSource[]> {
  if (!isDatabaseConfigured()) return fileListSources();
  const rows = await query<Record<string, unknown>>(
    "SELECT id, key, name, kind, config, enabled, created_at, updated_at FROM data_sources ORDER BY key",
  );
  return rows.map(toSource);
}

export async function createSource(input: DataSourceInput): Promise<DataSource> {
  if (!isDatabaseConfigured()) return fileCreateSource(input);
  const key = input.key.trim();
  const name = input.name.trim();
  if (!SOURCE_KEY_RE.test(key)) {
    throw new Error("Ungültiger Quell-Key (a-z, 0-9, _ und –, 1–64).");
  }
  if (!name) throw new Error("Name darf nicht leer sein.");
  const kind: SourceKind = (SOURCE_KINDS as readonly string[]).includes(input.kind) ? input.kind : "api";

  const dup = await query<{ n: string }>(`SELECT count(*)::text AS n FROM data_sources WHERE key = $1`, [key]);
  if (Number(dup[0]?.n ?? 0) > 0) throw new Error(`Quelle "${key}" existiert bereits.`);

  const pool = getPool();
  const inserted = await pool.query(
    `INSERT INTO data_sources (key, name, kind, config, enabled) VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [key, name, kind, JSON.stringify(encryptSourceConfig(input.config)), input.enabled ?? true],
  );
  return toSource(inserted.rows[0]);
}

export async function updateSource(id: number, patch: Partial<Pick<DataSourceInput, "name" | "kind" | "config" | "enabled">>): Promise<DataSource> {
  if (!isDatabaseConfigured()) return fileUpdateSource(id, patch as DataSourcePatch);
  const pool = getPool();
  const fields: string[] = [];
  const values: unknown[] = [];
  const push = (sql: string, v: unknown) => {
    fields.push(sql);
    values.push(v);
  };
  if (patch.name !== undefined) {
    if (!patch.name.trim()) throw new Error("Name darf nicht leer sein.");
    push(`name = $${values.length + 1}`, patch.name.trim());
  }
  if (patch.kind !== undefined) {
    const kind: SourceKind = (SOURCE_KINDS as readonly string[]).includes(patch.kind) ? patch.kind : "api";
    push(`kind = $${values.length + 1}`, kind);
  }
  if (patch.config !== undefined) push(`config = $${values.length + 1}`, JSON.stringify(encryptSourceConfig(patch.config)));
  if (patch.enabled !== undefined) push(`enabled = $${values.length + 1}`, Boolean(patch.enabled));
  if (fields.length === 0) {
    const rows = await query<Record<string, unknown>>("SELECT * FROM data_sources WHERE id = $1", [id]);
    if (rows.length === 0) throw new Error("Quelle nicht gefunden.");
    return toSource(rows[0]);
  }
  values.push(id);
  const rows = await pool.query(`UPDATE data_sources SET ${fields.join(", ")}, updated_at = now() WHERE id = $${values.length} RETURNING *`, values);
  if (rows.rowCount === 0) throw new Error("Quelle nicht gefunden.");
  return toSource(rows.rows[0]);
}

export async function deleteSource(id: number): Promise<void> {
  if (!isDatabaseConfigured()) return fileDeleteSource(id);
  const pool = getPool();
  const res = await pool.query(`DELETE FROM data_sources WHERE id = $1`, [id]);
  if (res.rowCount === 0) throw new Error("Quelle nicht gefunden.");
}
