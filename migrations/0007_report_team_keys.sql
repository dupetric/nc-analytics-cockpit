-- Match the existing editor schema for arbitrary team keys, including imported reports.
ALTER TABLE reports DROP CONSTRAINT reports_team_check;
ALTER TABLE reports ADD CONSTRAINT reports_team_check
  CHECK (team ~ '^[a-z0-9][a-z0-9_-]{0,63}$');
