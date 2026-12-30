import "server-only";
import { decryptSecret, encryptSecret, isEncrypted } from "./secrets";
import type { DataSource, SourceConfig, SourceConnection } from "./source-types";

const SENSITIVE_HEADER_RE = /^(authorization|x-api-key|api-key|x-auth-token|x-access-token)$/i;

export const SOURCE_SECRET_MASK = "••••••••";

type ConnWithDb = SourceConnection & { db?: { password?: string; [k: string]: unknown } };

function enc(v: string | undefined): string | undefined {
  if (!v || !v.trim()) return v;
  return isEncrypted(v) ? v : encryptSecret(v);
}

function dec(v: string | undefined): string | undefined {
  if (!v) return v;
  return isEncrypted(v) ? (decryptSecret(v) ?? v) : v;
}

function maskVal(v: string | undefined): string | undefined {
  if (v === undefined || v === "") return v;
  return SOURCE_SECRET_MASK;
}

function mapConnectionSecrets(
  conn: SourceConnection | undefined,
  fn: (v: string | undefined) => string | undefined,
): SourceConnection | undefined {
  if (!conn || typeof conn !== "object") return conn;
  const next: ConnWithDb = { ...conn };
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
  if (next.db && typeof next.db === "object" && next.db.password !== undefined) {
    next.db = {
      ...next.db,
      password: fn(next.db.password),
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

/** Replaces sensitive connection fields with `SOURCE_SECRET_MASK` before sending to browser/RSC props. */
export function maskSourceConfig(config: SourceConfig | undefined): SourceConfig {
  if (!config || typeof config !== "object") return {};
  return {
    ...config,
    ...(config.connection ? { connection: mapConnectionSecrets(config.connection, maskVal) } : {}),
  };
}

/** Masks sensitive fields inside a `DataSource` before returning over HTTP or passing via RSC props. */
export function maskDataSource(source: DataSource): DataSource {
  return {
    ...source,
    config: maskSourceConfig(source.config),
  };
}

function resolveMaskedValue(incoming: string | undefined, existing: string | undefined): string | undefined {
  if (incoming === SOURCE_SECRET_MASK) {
    return existing !== undefined ? dec(existing) : undefined;
  }
  return incoming;
}

/**
 * Merges an incoming `SourceConnection` (possibly containing `SOURCE_SECRET_MASK`) against an existing
 * stored connection, restoring stored secrets for masked fields while preserving updates and `""` clears.
 */
export function mergeMaskedConnection(
  incoming: SourceConnection | undefined,
  existing: SourceConnection | undefined,
): SourceConnection | undefined {
  if (!incoming || typeof incoming !== "object") return incoming;
  const inc = incoming as ConnWithDb;
  const ext = existing as ConnWithDb | undefined;
  const next: ConnWithDb = { ...inc };

  if (inc.token !== undefined) next.token = resolveMaskedValue(inc.token, ext?.token);
  if (inc.password !== undefined) next.password = resolveMaskedValue(inc.password, ext?.password);

  if (inc.auth && typeof inc.auth === "object") {
    next.auth = {
      ...inc.auth,
      ...(inc.auth.apiKey !== undefined
        ? { apiKey: resolveMaskedValue(inc.auth.apiKey, ext?.auth?.apiKey) }
        : {}),
      ...(inc.auth.password !== undefined
        ? { password: resolveMaskedValue(inc.auth.password, ext?.auth?.password) }
        : {}),
      ...(inc.auth.clientSecret !== undefined
        ? { clientSecret: resolveMaskedValue(inc.auth.clientSecret, ext?.auth?.clientSecret) }
        : {}),
    };
  }

  if (inc.db && typeof inc.db === "object" && inc.db.password !== undefined) {
    next.db = {
      ...inc.db,
      password: resolveMaskedValue(inc.db.password, ext?.db?.password),
    };
  }

  if (Array.isArray(inc.headers)) {
    const extHeaders = Array.isArray(ext?.headers) ? ext.headers : [];
    next.headers = inc.headers.map((h, i) => {
      if (!h || !SENSITIVE_HEADER_RE.test(h.name?.trim() ?? "")) return h;
      if (h.value !== SOURCE_SECRET_MASK) return h;
      const key = h.name.trim().toLowerCase();
      const sameIdx = extHeaders[i];
      const match =
        sameIdx && (sameIdx.name?.trim() ?? "").toLowerCase() === key
          ? sameIdx
          : extHeaders.find((eh) => eh && (eh.name?.trim() ?? "").toLowerCase() === key);
      return { ...h, value: (match ? dec(match.value) : undefined) ?? "" };
    });
  }

  return next;
}

/**
 * Merges an incoming `SourceConfig` (possibly containing `SOURCE_SECRET_MASK`) against an existing
 * stored `SourceConfig`.
 */
export function mergeMaskedSourceConfig(
  incoming: Record<string, unknown> | SourceConfig | undefined,
  existing: SourceConfig | undefined,
): SourceConfig {
  if (!incoming || typeof incoming !== "object") return {};
  const c = incoming as SourceConfig;
  return {
    ...c,
    ...(c.connection
      ? { connection: mergeMaskedConnection(c.connection, existing?.connection) }
      : {}),
  };
}
