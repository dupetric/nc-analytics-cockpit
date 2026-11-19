-- Issue #4: Datenbank im Hintergrund (Epic-Phase 1 "Fundament")
-- PostgreSQL als Historienspeicher: Tageswerte und stündliche Momentaufnahmen,
-- plus Grundtabellen für Benutzer/Rollen, Datenquellen und Berichts-Definitionen.

-- Zeitreihen: Snapshots als JSONB (vollständiger Dashboard-Stand)

CREATE TABLE snapshots (
  id           bigserial     PRIMARY KEY,
  team         text          NOT NULL CHECK (team IN ('basic', 'technical')),
  generated_at timestamptz   NOT NULL,
  data_as_of   timestamptz,
  source       text          NOT NULL DEFAULT 'tidi',
  payload      jsonb         NOT NULL,
  created_at   timestamptz   NOT NULL DEFAULT now(),
  UNIQUE (team, generated_at)
);

CREATE INDEX snapshots_team_time_idx ON snapshots (team, generated_at DESC);

-- Tageswerte je Kennzahl/Team (day/7d/30d)

CREATE TABLE metric_daily (
  id         bigserial     PRIMARY KEY,
  team       text          NOT NULL CHECK (team IN ('basic', 'technical')),
  metric     text          NOT NULL,
  label      text          NOT NULL,
  horizon    text          NOT NULL DEFAULT 'day' CHECK (horizon IN ('day', '7d', '30d')),
  day        date          NOT NULL,
  value      numeric       NOT NULL,
  unit       text,
  source     text          NOT NULL DEFAULT 'tidi',
  created_at timestamptz   NOT NULL DEFAULT now(),
  UNIQUE (team, metric, horizon, day)
);

CREATE INDEX metric_daily_day_idx ON metric_daily (team, horizon, day DESC);

-- Stündliche Momentaufnahmen (aktiv, wartend, Auslastung u.ä.)

CREATE TABLE metric_hourly (
  id          bigserial     PRIMARY KEY,
  team        text          NOT NULL CHECK (team IN ('basic', 'technical')),
  metric      text          NOT NULL,
  label       text          NOT NULL,
  captured_at timestamptz   NOT NULL,
  value       numeric       NOT NULL,
  source      text          NOT NULL DEFAULT 'tidi',
  created_at  timestamptz   NOT NULL DEFAULT now(),
  UNIQUE (team, metric, captured_at)
);

CREATE INDEX metric_hourly_time_idx ON metric_hourly (team, captured_at DESC);

-- Grundtabelle Benutzer + Rollen (Story 3, Rollen und Berechtigungsprüfung)

CREATE TABLE users (
  id         bigserial     PRIMARY KEY,
  subject    text          NOT NULL UNIQUE,
  email      text          UNIQUE,
  name       text          NOT NULL DEFAULT '',
  -- kommaseparierte teams, siehe src/lib/teams.ts
  teams      text          NOT NULL DEFAULT '',
  role       text          NOT NULL DEFAULT 'employee'
             CHECK (role IN ('employee', 'teamlead', 'head_of_cs', 'admin')),
  created_at timestamptz   NOT NULL DEFAULT now(),
  updated_at timestamptz   NOT NULL DEFAULT now()
);

-- Datenquellen-Konfiguration (Issue 5)

CREATE TABLE data_sources (
  id         bigserial     PRIMARY KEY,
  key        text          NOT NULL UNIQUE,
  name       text          NOT NULL,
  kind       text          NOT NULL DEFAULT 'mcp',
  config     jsonb         NOT NULL DEFAULT '{}'::jsonb,
  enabled    boolean       NOT NULL DEFAULT true,
  created_at timestamptz   NOT NULL DEFAULT now(),
  updated_at timestamptz   NOT NULL DEFAULT now()
);

-- Berichts-Definitionen (Issues 3/6: Editor, MDX) und ausgeführte Läufe

CREATE TABLE reports (
  id         bigserial     PRIMARY KEY,
  title      text          NOT NULL,
  definition jsonb         NOT NULL DEFAULT '{}'::jsonb,
  owner_sub  text          REFERENCES users (subject) ON DELETE SET NULL,
  created_at timestamptz   NOT NULL DEFAULT now(),
  updated_at timestamptz   NOT NULL DEFAULT now()
);

CREATE TABLE report_runs (
  id           bigserial     PRIMARY KEY,
  report_id    bigint        REFERENCES reports (id) ON DELETE CASCADE,
  team         text          NOT NULL CHECK (team IN ('basic', 'technical')),
  generated_at timestamptz   NOT NULL,
  result       jsonb         NOT NULL,
  created_at   timestamptz   NOT NULL DEFAULT now()
);

CREATE INDEX report_runs_report_idx ON report_runs (report_id, generated_at DESC);
