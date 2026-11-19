-- Issue #2: Einfacher Login ohne ADFS (AUTH_MODE=local)
-- Lokale Benutzer melden sich mit Benutzername + Passwort an.
-- OIDC-Benutzer (AUTH_MODE=oidc) lassen username/password_hash leer –
-- sie werden weiterhin über ihren subject/email identifiziert.
-- Passwörter werden mit bcrypt (bcryptjs) gehasht, niemals im Klartext gespeichert.

ALTER TABLE users
  ADD COLUMN username      text,
  ADD COLUMN password_hash text,
  ADD COLUMN is_active     boolean NOT NULL DEFAULT true;

-- username ist optional (nur lokale Benutzer), aber eindeutig, wenn gesetzt.
CREATE UNIQUE INDEX users_username_uniq ON users (username) WHERE username IS NOT NULL;
