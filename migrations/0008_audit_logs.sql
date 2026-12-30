CREATE TABLE IF NOT EXISTS audit_logs (
  id         bigserial   PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  actor_sub  text        NOT NULL,
  actor_name text,
  action     text        NOT NULL,
  target_type text,
  target_id  text,
  outcome    text        NOT NULL DEFAULT 'ok',
  meta       jsonb       NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS audit_logs_created_at_idx ON audit_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS audit_logs_action_idx ON audit_logs (action, created_at DESC);
