import { isDatabaseConfigured, query } from "./pool";
import { snapshotSchema, type Snapshot } from "../report/schema";
import type { Team } from "../teams";

/** Deterministic slug for a metric label (kept stable for lookups). */
export function metricSlug(label: string): string {
  const s = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return s || "metric";
}

/**
 * Persists a snapshot into the PostgreSQL history store (best effort).
 * Returns false when no database is configured or the write failed; callers
 * should keep the JSON file fallback regardless.
 */
export async function saveSnapshotPersistent(s: Snapshot): Promise<boolean> {
  if (!isDatabaseConfigured()) return false;
  try {
    const dataAsOf = s.dataAsOf ? s.dataAsOf : s.generatedAt;
    const day = new Date(s.generatedAt).toISOString().slice(0, 10);

    await query(
      `INSERT INTO snapshots (team, generated_at, data_as_of, source, payload)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       ON CONFLICT (team, generated_at) DO UPDATE
         SET data_as_of = EXCLUDED.data_as_of, source = EXCLUDED.source, payload = EXCLUDED.payload`,
      [s.team, s.generatedAt, dataAsOf, s.source, JSON.stringify(s)],
    );

    for (const horizon of ["day", "7d", "30d"] as const) {
      for (const kpi of s.kpis[horizon] ?? []) {
        await query(
          `INSERT INTO metric_daily (team, metric, label, horizon, day, value, unit, source)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (team, metric, horizon, day)
           DO UPDATE SET value = EXCLUDED.value, unit = EXCLUDED.unit, source = EXCLUDED.source`,
          [s.team, metricSlug(kpi.label), kpi.label, horizon, day, kpi.value, kpi.suffix ?? null, s.source],
        );
      }
    }

    for (const queue of s.openByQueue ?? []) {
      await query(
        `INSERT INTO metric_hourly (team, metric, label, captured_at, value, source)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (team, metric, captured_at)
         DO UPDATE SET value = EXCLUDED.value, source = EXCLUDED.source`,
        [s.team, `open:${metricSlug(queue.name)}`, queue.name, s.generatedAt, queue.open, s.source],
      );
    }

    return true;
  } catch (err) {
    console.error(JSON.stringify({ event: "db_snapshot_write_failed", team: s.team, error: String(err) }));
    return false;
  }
}

/** Latest snapshot from PostgreSQL, or null when unavailable/not configured. */
export async function loadLatestPersistent(team: Team): Promise<Snapshot | null> {
  if (!isDatabaseConfigured()) return null;
  try {
    const rows = await query<{ payload: unknown }>(
      `SELECT payload FROM snapshots WHERE team = $1 ORDER BY generated_at DESC LIMIT 1`,
      [team],
    );
    if (rows.length === 0) return null;
    const parsed = snapshotSchema.safeParse(rows[0].payload);
    if (!parsed.success) {
      console.error(JSON.stringify({ event: "db_snapshot_invalid", team, error: parsed.error.message }));
      return null;
    }
    return parsed.data;
  } catch (err) {
    console.error(JSON.stringify({ event: "db_snapshot_read_failed", team, error: String(err) }));
    return null;
  }
}

/** True when a DB is configured – used by the health endpoint and scripts. */
export function databaseEnabled(): boolean {
  return isDatabaseConfigured();
}
