-- 0010: Scheduled Report Digests & Threshold Alerts (alert_rules + alert_deliveries)

CREATE TABLE IF NOT EXISTS alert_rules (
  id                SERIAL PRIMARY KEY,
  name              TEXT NOT NULL,
  kind              TEXT NOT NULL CHECK (kind IN ('digest', 'threshold')),
  enabled           BOOLEAN NOT NULL DEFAULT true,
  report_slug       TEXT NOT NULL,
  schedule          JSONB NOT NULL,
  condition         JSONB,
  channel           JSONB NOT NULL,
  owner_sub         TEXT NOT NULL DEFAULT '',
  owner_name        TEXT NOT NULL DEFAULT '',
  last_evaluated_at TIMESTAMPTZ,
  last_triggered_at TIMESTAMPTZ,
  last_status       TEXT,
  last_error        TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_alert_rules_enabled ON alert_rules (enabled, id);

CREATE TABLE IF NOT EXISTS alert_deliveries (
  id             SERIAL PRIMARY KEY,
  rule_id        INTEGER REFERENCES alert_rules(id) ON DELETE CASCADE,
  rule_name      TEXT NOT NULL,
  kind           TEXT NOT NULL,
  trigger_kind   TEXT NOT NULL CHECK (trigger_kind IN ('schedule', 'manual', 'test')),
  status         TEXT NOT NULL CHECK (status IN ('sent', 'ok_no_trigger', 'cooldown_skipped', 'failed')),
  measured_value DOUBLE PRECISION,
  summary        TEXT,
  error_message  TEXT,
  duration_ms    INTEGER NOT NULL DEFAULT 0,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_alert_deliveries_created ON alert_deliveries (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_alert_deliveries_rule ON alert_deliveries (rule_id, created_at DESC);
