import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { closePool, getPool } from "./pool";

/**
 * Minimal query interface so the same runner works with a real pg.Pool and
 * with the embedded PostgreSQL smoke test.
 */
export interface Queryable {
  query<T = unknown>(text: string, params?: unknown[]): Promise<{ rows: T[]; rowCount: number | null }>;
}

const MIGRATIONS_DIR = path.resolve(process.cwd(), "migrations");

/** Strips SQL comments and splits a migration file into single statements. */
export function splitSqlStatements(sql: string): string[] {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/--[^\n]*/g, "")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => (s.endsWith(";") ? s : `${s};`));
}

/**
 * Applies pending .sql files from migrations/ in order. Each file runs inside
 * a transaction and is recorded in _migrations afterwards. Returns the list of
 * files that were applied by this call.
 */
export async function runMigrations(q: Queryable): Promise<string[]> {
  await q.query(
    `CREATE TABLE IF NOT EXISTS _migrations (
      name       text        PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`,
  );

  const res = await q.query<{ name: string }>(`SELECT name FROM _migrations`);
  const applied = new Set(res.rows.map((r) => r.name));
  const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();

  const appliedNow: string[] = [];
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = (await readFile(path.join(MIGRATIONS_DIR, file), "utf8")).trim();
    if (!sql) continue;

    try {
      await q.query("BEGIN");
      for (const statement of splitSqlStatements(sql)) {
        await q.query(statement);
      }
      await q.query(`INSERT INTO _migrations (name) VALUES ($1)`, [file]);
      await q.query("COMMIT");
    } catch (err) {
      await q.query("ROLLBACK").catch(() => undefined);
      throw new Error(`Migration ${file} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    appliedNow.push(file);
  }
  return appliedNow;
}

/** Migrates using the configured DATABASE_URL (fails when it is not set). */
export async function migrateDatabase(): Promise<string[]> {
  const client = await getPool().connect();
  try {
    return await runMigrations(client);
  } finally {
    client.release();
    await closePool();
  }
}
