/**
 * Shared client-side fetch helper for /settings admin endpoints.
 * Checks `res.ok` before parsing JSON and catches empty or non-JSON bodies so
 * raw browser parse errors never leak into the UI.
 */

export type SettingsFetchErrorKind = "http" | "network" | "invalid_json";

export class SettingsFetchError extends Error {
  readonly status?: number;
  readonly serverMessage?: string;
  readonly kind: SettingsFetchErrorKind;

  constructor(options: { status?: number; serverMessage?: string; kind: SettingsFetchErrorKind }) {
    const detail = options.serverMessage ?? (options.status ? `HTTP ${options.status}` : options.kind);
    super(detail);
    this.name = "SettingsFetchError";
    this.status = options.status;
    this.serverMessage = options.serverMessage;
    this.kind = options.kind;
  }
}

export function toSettingsFetchError(err: unknown): SettingsFetchError {
  if (err instanceof SettingsFetchError) return err;
  return new SettingsFetchError({ kind: "network" });
}

/**
 * Formats an error from a write/mutation action for inline display: prefers an
 * explicit server validation message and otherwise falls back to a localized
 * generic message with an optional HTTP status code.
 */
export function formatSettingsError(err: unknown, fallback: string): string {
  const fetchErr = toSettingsFetchError(err);
  if (fetchErr.serverMessage) return fetchErr.serverMessage;
  return fetchErr.status ? `${fallback} (HTTP ${fetchErr.status})` : fallback;
}

export async function fetchSettingsJson<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body !== undefined && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  let res: Response;
  try {
    res = await fetch(url, { ...init, headers });
  } catch {
    throw new SettingsFetchError({ kind: "network" });
  }

  if (!res.ok) {
    let serverMessage: string | undefined;
    try {
      const text = await res.text();
      if (text.trim()) {
        const parsed = JSON.parse(text) as { error?: unknown };
        if (typeof parsed?.error === "string" && parsed.error.trim()) {
          serverMessage = parsed.error.trim();
        }
      }
    } catch {
      // Empty or non-JSON error body (e.g. HTTP 500 without DATABASE_URL).
    }
    throw new SettingsFetchError({ status: res.status, serverMessage, kind: "http" });
  }

  if (res.status === 204) {
    return undefined as T;
  }

  let text: string;
  try {
    text = await res.text();
  } catch {
    throw new SettingsFetchError({ status: res.status, kind: "invalid_json" });
  }

  if (!text.trim()) {
    throw new SettingsFetchError({ status: res.status, kind: "invalid_json" });
  }

  try {
    return JSON.parse(text) as T;
  } catch {
    throw new SettingsFetchError({ status: res.status, kind: "invalid_json" });
  }
}
