-- 0009: Stateless PostgreSQL storage for personal start-page layouts + RBAC roles on dashboard spaces.

CREATE TABLE IF NOT EXISTS user_home_layouts (
  sub_hash   TEXT PRIMARY KEY,
  payload    JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE dashboard_spaces
  ADD COLUMN IF NOT EXISTS roles JSONB NOT NULL DEFAULT '[]'::jsonb;
