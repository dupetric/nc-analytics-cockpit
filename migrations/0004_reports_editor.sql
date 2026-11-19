-- Issue #3: Reports-Editor (Speicherung in der reports-Tabelle)
-- Die Berichts-Definitionen aus dem Editor werden im Zweischicht-Betrieb gespeichert:
-- immer als JSON-Datei (REPORT_DEFINITIONS_DIR) und zusätzlich hier in PostgreSQL,
-- sobald DATABASE_URL gesetzt ist.
-- Das Grundschema (id, title, definition, owner_sub, created_at, updated_at) kam schon
-- in 0001_init.sql. Hier ergänzen wir die Felder, die das Listing und die
-- Berechtigungsprüfung des Editors brauchen.

ALTER TABLE reports
  ADD COLUMN slug            text,
  ADD COLUMN description     text,
  ADD COLUMN team            text
    CHECK (team IN ('basic', 'technical')),
  ADD COLUMN status          text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'published')),
  ADD COLUMN updated_by_sub  text,
  ADD COLUMN published_at    timestamptz;

-- definition trägt jetzt { mdx, revisions, ownerName } – die Such-/Filterfelder
-- stehen als Spalten oben. Existierende Zeilen (falls welche da sind) bekommen
-- einen stabilen Slug auf Basis der id.
UPDATE reports SET slug = 'r' || id WHERE slug IS NULL;

ALTER TABLE reports ALTER COLUMN slug SET NOT NULL;

CREATE UNIQUE INDEX reports_slug_uniq ON reports (slug);
CREATE INDEX reports_status_idx  ON reports (status);
CREATE INDEX reports_team_idx    ON reports (team);
CREATE INDEX reports_owner_idx   ON reports (owner_sub);
