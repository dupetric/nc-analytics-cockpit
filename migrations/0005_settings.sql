-- Issue #17: In den Einstellungen pflegbare Konfiguration (Branding usw.).
-- Einfache key/value-Ablage (jsonb); Env-Variablen dienen als Default, die DB überschreibt.

CREATE TABLE settings (
  key        text PRIMARY KEY,
  value      jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
