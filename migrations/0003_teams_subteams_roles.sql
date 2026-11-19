-- Issue #2 (Folge): Subteams, Rollen je Team, neue Rollen.
--  * head_of_cs -> head_of
--  * neue Rolle: report_editor
--  * teams: generisch verschachtelbar (parent_id = Subteam-Struktur)
--  * user_teams: Rolle je Team-Mitgliedschaft (admin bleibt global und braucht kein Team)

-- 1) users.role – Rollenset erweitern und head_of_cs umbenennen
ALTER TABLE users DROP CONSTRAINT users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check
  CHECK (role IN ('employee', 'teamlead', 'head_of', 'report_editor', 'admin'));
UPDATE users SET role = 'head_of' WHERE role = 'head_of_cs';

-- 2) teams – hierarchisch (parent_id = übergeordnetes Team / Subteams)
CREATE TABLE teams (
  id         bigserial PRIMARY KEY,
  key        text NOT NULL UNIQUE,
  name       text NOT NULL,
  parent_id  bigint REFERENCES teams (id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Seed: Parent "Kundensupport" mit den beiden Cockpit-Teams als Subteams
INSERT INTO teams (key, name) VALUES ('support', 'Kundensupport');
INSERT INTO teams (key, name, parent_id)
  VALUES ('basic', 'Team Basic', (SELECT id FROM teams WHERE key = 'support')),
         ('technical', 'Team Technical', (SELECT id FROM teams WHERE key = 'support'));

-- 3) user_teams – Rolle je Team-Mitgliedschaft (admin ist global und hier nie enthalten)
CREATE TABLE user_teams (
  user_id bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  team_id bigint NOT NULL REFERENCES teams (id) ON DELETE CASCADE,
  role    text NOT NULL CHECK (role IN ('employee', 'teamlead', 'head_of', 'report_editor')),
  PRIMARY KEY (user_id, team_id)
);

-- 4) Backfill: bisherige comma-Teams + role -> Mitgliedschaften (admin wird employee je Team)
INSERT INTO user_teams (user_id, team_id, role)
SELECT u.id, t.id, CASE WHEN u.role = 'admin' THEN 'employee' ELSE u.role END
  FROM users u
  JOIN unnest(string_to_array(u.teams, ',')) AS x(team) ON btrim(x.team) <> ''
  JOIN teams t ON t.key = btrim(x.team);

-- 5) teams-Spalte entfällt – Mitgliedschaften stehen jetzt in user_teams
ALTER TABLE users DROP COLUMN teams;
