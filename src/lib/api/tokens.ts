import { createHash, randomBytes } from "node:crypto";
import { getPool, query } from "../db/pool";
import { refreshLocalUser } from "../local-auth";
import type { User } from "../session";

/*
 * Personal access tokens (Issue #10) for the API and the MCP server.
 * Only a SHA-256 hash of the secret is stored; the plain secret is returned once
 * on creation and never kept/logged.
 */

export const TOKEN_PREFIX = "pcp_";
import { DEFAULT_SCOPE } from "./scope-groups";
import type { TokenScopeGroup } from "./scope-groups";
export { DEFAULT_SCOPE, TOKEN_SCOPE_GROUPS, type TokenScopeGroup } from "./scope-groups";

export type TokenRecord = {
  id: number;
  userId: number;
  username: string | null;
  name: string;
  scopes: string;
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
};

export function hashToken(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

export function generateSecret(): string {
  return TOKEN_PREFIX + randomBytes(24).toString("base64url");
}

export function normalizeScopes(scopes: string[]): string {
  const list = [...new Set(scopes.map((s) => s.trim().toLowerCase()).filter(Boolean))];
  if (list.length === 0 || list.includes("*") || list.includes("read")) {
    return list.includes("*") ? "*" : DEFAULT_SCOPE;
  }
  return list.join(",");
}

/** Whether a token's scope list allows a given read group. */
export function hasScope(tokenScopes: string, group: TokenScopeGroup): boolean {
  const set = new Set(tokenScopes.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
  return set.has("*") || set.has("read") || set.has(group);
}

export async function listTokens(): Promise<TokenRecord[]> {
  const rows = await query<{
    id: string; user_id: string; username: string | null; name: string; scopes: string;
    created_at: string; expires_at: string | null; last_used_at: string | null; revoked_at: string | null;
  }>(
    `SELECT t.id, t.user_id, u.username, t.name, t.scopes,
            t.created_at, t.expires_at, t.last_used_at, t.revoked_at
       FROM tokens t JOIN users u ON u.id = t.user_id
      ORDER BY t.created_at DESC`,
  );
  return rows.map((r) => ({
    id: Number(r.id),
    userId: Number(r.user_id),
    username: r.username,
    name: r.name,
    scopes: r.scopes,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    lastUsedAt: r.last_used_at,
    revokedAt: r.revoked_at,
  }));
}

/**
 * Creates a token for a user. Returns the record plus the plain secret,
 * which is shown to the user exactly once.
 */
export async function createToken(input: {
  userId: number;
  name: string;
  scopes?: string[];
  expiresInDays?: number | null;
}): Promise<{ record: TokenRecord; secret: string }> {
  const name = input.name.trim();
  if (!name) throw new Error("Name darf nicht leer sein.");
  const scopes = normalizeScopes(input.scopes ?? []);
  const secret = generateSecret();
  const pool = getPool();
  const inserted = await pool.query(
    `INSERT INTO tokens (user_id, name, token_hash, scopes, expires_at)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [
      input.userId,
      name,
      hashToken(secret),
      scopes,
      input.expiresInDays ? new Date(Date.now() + input.expiresInDays * 86_400_000) : null,
    ],
  );
  const id = Number(inserted.rows[0].id);
  const record = (await listTokens()).find((t) => t.id === id);
  if (!record) throw new Error("Token konnte nicht geladen werden.");
  return { record, secret };
}

export async function revokeToken(id: number): Promise<void> {
  const pool = getPool();
  const res = await pool.query(`UPDATE tokens SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL`, [id]);
  // Soft-delete: a DELETEd token row would break "revoked_at IS NULL" bookkeeping of last-used.
  if (res.rowCount === 0) {
    // Already revoked or gone – hard delete instead so the list stays clean.
    await pool.query(`DELETE FROM tokens WHERE id = $1`, [id]);
  }
}

/**
 * Resolves a Bearer PAT to (user, scopes) with STRICT role binding:
 * the user is reloaded from the DB (same path as UI sessions), and only
 * tokens that are active, not expired and not revoked are accepted.
 */
export async function resolveApiUser(
  bearerOrSecret: string | null | undefined,
): Promise<{ user: User; scopes: string[] } | null> {
  if (!bearerOrSecret) return null;
  const secret = bearerOrSecret.startsWith("Bearer ")
    ? bearerOrSecret.slice("Bearer ".length).trim()
    : bearerOrSecret.trim();
  if (!secret) return null;
  const rows = await query<{ user_id: string; subject: string; scopes: string; expires_at: string | null; revoked_at: string | null; id: string }>(
    `SELECT t.id, t.user_id, u.subject, t.scopes, t.expires_at, t.revoked_at
       FROM tokens t JOIN users u ON u.id = t.user_id
      WHERE t.token_hash = $1`,
    [hashToken(secret)],
  );
  const row = rows[0];
  if (!row) return null;
  if (row.revoked_at) return null;
  if (row.expires_at && new Date(row.expires_at).getTime() < Date.now()) return null;

  const user = await refreshLocalUser(row.subject);
  if (!user) return null; // Benutzer gelöscht/deaktiviert → Token tot

  // Touch last_used (fire and forget, but a failing write must not break the request).
  getPool()
    .query(`UPDATE tokens SET last_used_at = now() WHERE id = $1`, [Number(row.id)])
    .catch(() => undefined);

  const scopes = row.scopes.split(",").map((s) => s.trim()).filter(Boolean);
  return { user, scopes };
}
