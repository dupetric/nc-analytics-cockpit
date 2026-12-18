-- Migration 0006: Production Data Pipeline (Single Source of Truth + Async Sync Queue + Sync Run History)
--
-- Moves remaining operational metadata (cube definitions, source table descriptors,
-- dashboards, dashboard spaces, report folders) into PostgreSQL when DATABASE_URL is set,
-- and introduces durable background job queueing (`sync_jobs`) and sync audit history
-- (`sync_runs`) for horizontal scalability and full observability.

CREATE TABLE IF NOT EXISTS cube_definitions (
  id          TEXT PRIMARY KEY,
  payload     JSONB NOT NULL,
  updated_by  TEXT,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS source_tables (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL,
  payload     JSONB NOT NULL,
  updated_by  TEXT,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS dashboards (
  slug        TEXT PRIMARY KEY,
  title       TEXT NOT NULL,
  space_id    TEXT,
  payload     JSONB NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS dashboard_spaces (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS report_folders (
  id          TEXT PRIMARY KEY,
  cube        TEXT NOT NULL,
  name        TEXT NOT NULL,
  roles       JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_report_folders_cube ON report_folders (cube);

CREATE TABLE IF NOT EXISTS sync_jobs (
  id            BIGSERIAL PRIMARY KEY,
  target_type   TEXT NOT NULL DEFAULT 'cube_source',
  target_id     TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'queued',
  trigger_kind  TEXT NOT NULL DEFAULT 'manual',
  requested_by  TEXT,
  options       JSONB NOT NULL DEFAULT '{}'::jsonb,
  attempts      INTEGER NOT NULL DEFAULT 0,
  max_attempts  INTEGER NOT NULL DEFAULT 3,
  run_after     TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_at     TIMESTAMPTZ,
  locked_by     TEXT,
  started_at    TIMESTAMPTZ,
  finished_at   TIMESTAMPTZ,
  last_error    TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_sync_jobs_status_run_after ON sync_jobs (status, run_after);
CREATE INDEX IF NOT EXISTS idx_sync_jobs_target ON sync_jobs (target_id, status);

CREATE TABLE IF NOT EXISTS sync_runs (
  id              BIGSERIAL PRIMARY KEY,
  job_id          BIGINT,
  source_id       TEXT NOT NULL,
  source_key      TEXT,
  source_label    TEXT,
  trigger_kind    TEXT NOT NULL DEFAULT 'manual',
  triggered_by    TEXT,
  status          TEXT NOT NULL,
  rows_loaded     INTEGER NOT NULL DEFAULT 0,
  columns_added   JSONB NOT NULL DEFAULT '[]'::jsonb,
  columns_removed JSONB NOT NULL DEFAULT '[]'::jsonb,
  drift_policy    TEXT NOT NULL DEFAULT 'evolve',
  extraction_mode TEXT,
  duration_ms     INTEGER NOT NULL DEFAULT 0,
  error_message   TEXT,
  started_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at     TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_sync_runs_source_started ON sync_runs (source_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_sync_runs_started ON sync_runs (started_at DESC);
