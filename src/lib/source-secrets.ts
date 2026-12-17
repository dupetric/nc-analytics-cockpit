import "server-only";
import { decryptSecret, encryptSecret, isEncrypted } from "./secrets";
import type { SourceConfig, SourceConnection } from "./source-types";

const SENSITIVE_HEADER_RE = /^(authorization|x-api-key|api-key|x-auth-token|x-access-token)$/i;

function enc(v: string | undefined): string | undefined {
  if (!v || !v.trim()) return v;
  return isEncrypted(v) ? v : encryptSecret(v);
}

function dec(v: string | undefined): string | undefined {
  if (!v) return v;
  return isEncrypted(v) ? (decryptSecret(v) ?? v) : v;
}

function mapConnectionSecrets(
  conn: SourceConnection | undefined,
  fn: (v: string | undefined) => string | undefined,
): SourceConnection | undefined {
  if (!conn || typeof conn !== "object") return conn;
  const next: SourceConnection = { ...conn };
  if (next.token !== undefined) next.token = fn(next.token);
  if (next.password !== undefined) next.password = fn(next.password);
  if (next.auth && typeof next.auth === "object") {
    next.auth = {
      ...next.auth,
      ...(next.auth.apiKey !== undefined ? { apiKey: fn(next.auth.apiKey) } : {}),
      ...(next.auth.password !== undefined ? { password: fn(next.auth.password) } : {}),
      ...(next.auth.clientSecret !== undefined ? { clientSecret: fn(next.auth.clientSecret) } : {}),
    };
  }
  if (Array.isArray(next.headers)) {
    next.headers = next.headers.map((h) =>
      h && SENSITIVE_HEADER_RE.test(h.name?.trim() ?? "")
        ? { ...h, value: fn(h.value) ?? "" }
        : h,
    );
  }
  return next;
}

/** Encrypts sensitive connection fields (tokens, passwords, Authorization headers) before persisting. */
export function encryptSourceConfig(config: Record<string, unknown> | SourceConfig | undefined): SourceConfig {
  if (!config || typeof config !== "object") return {};
  const c = config as SourceConfig;
  return {
    ...c,
    ...(c.connection ? { connection: mapConnectionSecrets(c.connection, enc) } : {}),
  };
}

/** Decrypts sensitive connection fields when loading a persisted source (backwards-compatible with plaintext). */
export function decryptSourceConfig(config: SourceConfig | undefined): SourceConfig {
  if (!config || typeof config !== "object") return {};
  return {
    ...config,
    ...(config.connection ? { connection: mapConnectionSecrets(config.connection, dec) } : {}),
  };
}

/** Encrypts a standalone `SourceConnection` (used by `definition-store.ts` API/MCP table metadata). */
export function encryptConnection(conn: SourceConnection): SourceConnection {
  return mapConnectionSecrets(conn, enc) ?? conn;
}

/** Decrypts a standalone `SourceConnection`. */
export function decryptConnection(conn: SourceConnection): SourceConnection {
  return mapConnectionSecrets(conn, dec) ?? conn;
}
