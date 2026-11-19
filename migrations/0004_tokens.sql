-- Issue #10: Persönliche Access-Tokens für die API (/api/v1) und den MCP-Server (/mcp).
-- Strenge Rollen-Verknüpfung: ein Token gehört genau einem Benutzer; seine Rechte sind
-- die Schnittmenge aus der Rolle/den Teams des Benutzers (frisch je Request) und dem
-- Scope des Tokens. Es wird nur der SHA-256-Hash des Secrets gespeichert.

CREATE TABLE tokens (
  id            bigserial PRIMARY KEY,
  user_id       bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name          text NOT NULL,
  token_hash    text NOT NULL UNIQUE,
  -- Kommaseparierte Scopes: 'read' bzw. '*' = alle Lese-Tools, sonst Gruppen:
  -- situation, actions, teamstats, reports, forecast
  scopes        text NOT NULL DEFAULT 'read',
  expires_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_used_at  timestamptz,
  revoked_at    timestamptz
);

CREATE INDEX tokens_user_idx ON tokens (user_id);
CREATE INDEX tokens_hash_idx ON tokens (token_hash);
