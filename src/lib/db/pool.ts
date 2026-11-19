import { Pool } from "pg";
import { getConfig } from "../config";

let pool: Pool | null = null;

/** True when DATABASE_URL is set – the app then uses the history store. */
export function isDatabaseConfigured(): boolean {
  return Boolean(getConfig().DATABASE_URL);
}

export function getPool(): Pool {
  if (!pool) {
    const { DATABASE_URL, DATABASE_POOL_MAX } = getConfig();
    if (!DATABASE_URL) {
      throw new Error("DATABASE_URL is not set – database is disabled (JSON fallback active)");
    }
    pool = new Pool({ connectionString: DATABASE_URL, max: DATABASE_POOL_MAX });
  }
  return pool;
}

/** Single helper so callers do not juggle with the pool directly. */
export async function query<T extends { [key: string]: unknown }>(
  text: string,
  params?: unknown[],
): Promise<T[]> {
  const result = await getPool().query<T>(text, params);
  return result.rows as T[];
}

export async function closePool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
  }
}
