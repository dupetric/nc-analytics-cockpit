/**
 * Pure helpers for prompt-driven MCP data-source extraction:
 *   - Strict read-only MCP tool filtering (matching `src/lib/tidi/mcp.ts`)
 *   - SSRF-safe MCP endpoint URL validation (remote HTTP(S) only; never stdio)
 *   - Dynamic date-template expansion (`{{today}}`, `{{today-30d}}`, etc.) for replayable recipes
 *   - Deterministic JSON/tabular extraction & flattening (zero-hallucination capture path)
 *   - Compact schema + 3-row sample summaries for LLM tool-loop context efficiency
 *
 * PURE module: no `fs`, no `next/*`, importable from server code and unit test scripts.
 */

import type { FetchedRow, McpDiscoveredTool } from "@/lib/source-types";

export const READ_ONLY_TOOL_PREFIX =
  /^(get|list|search|find|read|query|count|fetch|describe|show|lookup|inspect|export|select)[_-]/i;

const WRITE_LIKE_TOOL_PREFIX =
  /^(create|update|delete|remove|drop|insert|patch|put|post|set|write|edit|modify|close|reopen|assign|send|trigger|run|exec|execute|mutate|add|merge|archive|publish|revoke|purge|clear|reset)[_-]/i;

export type RawMcpToolMeta = {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
  };
};

/**
 * Classifies an MCP tool for read-only analytical extraction.
 * Destructive tools are ALWAYS blocked, even if listed in an allowlist.
 */
export function classifyMcpTool(
  tool: RawMcpToolMeta,
  allowList?: readonly string[],
): McpDiscoveredTool {
  const name = tool.name.trim();
  const description = (tool.description ?? "").trim();

  if (tool.annotations?.destructiveHint === true) {
    return { name, description, readOnly: false, blockedReason: "Als destruktiv markiert (destructiveHint)" };
  }

  const hasExplicitAllow = Boolean(allowList && allowList.length > 0);
  if (hasExplicitAllow) {
    if (allowList!.includes(name)) {
      return { name, description, readOnly: true };
    }
    return { name, description, readOnly: false, blockedReason: "Nicht in der Tool-Allowlist" };
  }

  if (tool.annotations?.readOnlyHint === true) {
    return { name, description, readOnly: true };
  }
  if (WRITE_LIKE_TOOL_PREFIX.test(name)) {
    return { name, description, readOnly: false, blockedReason: "Schreibender Tool-Name (nur Lese-Tools erlaubt)" };
  }
  if (READ_ONLY_TOOL_PREFIX.test(name)) {
    return { name, description, readOnly: true };
  }
  return {
    name,
    description,
    readOnly: false,
    blockedReason: "Kein readOnlyHint und kein Lese-Präfix (kann über Allowlist freigegeben werden)",
  };
}

function parsePureIpv4(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let out = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    out = (out << 8) | n;
  }
  return out >>> 0;
}

function parsePureIpv6(raw: string): bigint | null {
  const ip = raw.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  if (!ip.includes(":")) return null;
  let normalized = ip;
  const lastColon = ip.lastIndexOf(":");
  const tail = ip.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = parsePureIpv4(tail);
    if (v4 === null) return null;
    normalized = `${ip.slice(0, lastColon + 1)}${((v4 >>> 16) & 0xffff).toString(16)}:${(v4 & 0xffff).toString(16)}`;
  }
  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if ((halves.length === 1 && missing !== 0) || missing < 0) return null;
  const groups = [...left, ...Array<string>(missing).fill("0"), ...right];
  if (groups.length !== 8) return null;
  let acc = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    acc = (acc << 16n) | BigInt(parseInt(g, 16));
  }
  return acc;
}

/**
 * Validates that an MCP endpoint URL is remote HTTP(S) and does not point to
 * cloud metadata / link-local endpoints (or localhost in production).
 */
export function validateMcpEndpointUrl(
  rawUrl: string,
  opts?: { allowLocalhost?: boolean },
): { ok: true; url: URL } | { ok: false; error: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) return { ok: false, error: "Keine MCP-Server-URL angegeben." };

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "Ungültige MCP-Server-URL (http:// oder https:// erforderlich)." };
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false, error: "Nur HTTP(S)-Endpunkte sind als MCP-Datenquelle erlaubt (kein stdio/file)." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "Zugangsdaten direkt in der URL sind nicht erlaubt – bitte Auth-Felder nutzen." };
  }

  const rawHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").split("%")[0]?.replace(/\.$/, "") ?? "";
  let host = rawHost;
  const v6 = parsePureIpv6(rawHost);
  if (v6 !== null && (v6 >> 32n) === 0xffffn) {
    const v4 = v6 & 0xffffffffn;
    host = `${(v4 >> 24n) & 0xffn}.${(v4 >> 16n) & 0xffn}.${(v4 >> 8n) & 0xffn}.${v4 & 0xffn}`;
  }

  const v4Int = parsePureIpv4(host);
  const isV4Unspecified = v4Int !== null && (v4Int >>> 24) === 0;
  const isV4LinkLocal = v4Int !== null && (v4Int >>> 16) === ((169 << 8) | 254);
  const isV4Loopback = v4Int !== null && (v4Int >>> 24) === 127;
  const isV6Unspecified = v6 !== null && v6 === 0n && host.includes(":");
  const isV6Loopback = v6 !== null && v6 === 1n && host.includes(":");
  const isV6LinkLocal = v6 !== null && (v6 >> 118n) === 0x3fan && host.includes(":"); // fe80::/10
  const isV6AwsImds = v6 !== null && v6 === 0xfd000ec2000000000000000000000254n && host.includes(":");

  if (
    !host ||
    host === "metadata.google.internal" ||
    host === "metadata.goog" ||
    host === "metadata" ||
    host === "instance-data" ||
    host === "100.100.100.200" ||
    isV4Unspecified ||
    isV4LinkLocal ||
    isV6Unspecified ||
    isV6LinkLocal ||
    isV6AwsImds
  ) {
    return { ok: false, error: `Der Host „${host || rawHost}“ ist aus Sicherheitsgründen blockiert.` };
  }

  const allowLocal = opts?.allowLocalhost ?? process.env.NODE_ENV !== "production";
  if (!allowLocal && (host === "localhost" || host.endsWith(".localhost") || isV4Loopback || isV6Loopback)) {
    return { ok: false, error: "Lokale Loopback-Endpunkte sind im Produktionsbetrieb nicht erlaubt." };
  }

  return { ok: true, url: parsed };
}

/** Shifts an ISO date `"YYYY-MM-DD"` in UTC by `amount` days, months, or years. */
function shiftIsoDate(todayIso: string, sign: 1 | -1, amount: number, unit: "d" | "m" | "y"): string {
  const [y, m, d] = todayIso.split("-").map(Number);
  const dt = new Date(Date.UTC(y ?? 2026, (m ?? 1) - 1, d ?? 1));
  if (unit === "d") dt.setUTCDate(dt.getUTCDate() + sign * amount);
  else if (unit === "m") dt.setUTCMonth(dt.getUTCMonth() + sign * amount);
  else dt.setUTCFullYear(dt.getUTCFullYear() + sign * amount);
  return dt.toISOString().slice(0, 10);
}

const DATE_TEMPLATE_RE = /\{\{\s*today(?:\s*([+-])\s*(\d+)\s*([dmy]))?\s*\}\}/gi;

/**
 * Recursively expands `{{today}}`, `{{today-30d}}`, `{{today+7d}}`, `{{today-3m}}`, `{{today-1y}}`
 * placeholders inside recipe arguments so deterministic refreshes roll forward automatically.
 */
export function expandDateTemplates<T>(value: T, todayIso = new Date().toISOString().slice(0, 10)): T {
  if (typeof value === "string") {
    return value.replace(DATE_TEMPLATE_RE, (_m, op?: string, num?: string, unit?: string) => {
      if (!op || !num || !unit) return todayIso;
      const sign: 1 | -1 = op === "-" ? -1 : 1;
      return shiftIsoDate(todayIso, sign, Number(num), unit.toLowerCase() as "d" | "m" | "y");
    }) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => expandDateTemplates(item, todayIso)) as T;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = expandDateTemplates(v, todayIso);
    }
    return out as T;
  }
  return value;
}

/** Resolves a dot-path inside an arbitrary JSON object (e.g. `"data.tickets"`). */
export function resolveDotPath(data: unknown, dotPath: string): unknown {
  let cur: unknown = data;
  for (const seg of dotPath.split(".").map((s) => s.trim()).filter(Boolean)) {
    if (!cur || typeof cur !== "object") return undefined;
    if (Array.isArray(cur)) {
      const idx = Number(seg);
      if (!Number.isInteger(idx)) return undefined;
      cur = cur[idx];
    } else {
      cur = (cur as Record<string, unknown>)[seg];
    }
  }
  return cur;
}

/** Converts an arbitrary scalar/object cell value into a flat string for ClickHouse / cube storage. */
function cellString(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) {
    return v.every((x) => x === null || typeof x !== "object")
      ? v.filter((x) => x !== null && x !== undefined).map(String).join(", ")
      : JSON.stringify(v);
  }
  return JSON.stringify(v);
}

/**
 * Flattens one JSON object into a `FetchedRow` (`Record<string, string>`).
 * - When `columnMap` (`targetCol -> sourceDotPath`) is provided, extracts only those mapped columns.
 * - Otherwise preserves top-level fields and flattens shallow 1-level nested plain objects (`user.name` -> `user_name`).
 */
export function flattenObjectRow(
  obj: Record<string, unknown>,
  columnMap?: Record<string, string>,
): FetchedRow {
  const row: FetchedRow = {};
  if (columnMap && Object.keys(columnMap).length > 0) {
    for (const [target, srcPath] of Object.entries(columnMap)) {
      const key = target.trim();
      if (!key) continue;
      row[key] = cellString(resolveDotPath(obj, srcPath));
    }
    return row;
  }

  for (const [k, v] of Object.entries(obj)) {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const entries = Object.entries(v as Record<string, unknown>);
      if (entries.length > 0 && entries.length <= 12 && entries.every(([, nv]) => nv === null || typeof nv !== "object")) {
        for (const [nk, nv] of entries) {
          row[`${k}_${nk}`] = cellString(nv);
        }
        continue;
      }
    }
    row[k] = cellString(v);
  }
  return row;
}

/** Attempts to parse JSON from an MCP tool text response (tolerating fenced ```json blocks). */
export function tryParseMcpJson(rawText: string): unknown | undefined {
  const trimmed = rawText.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced?.[1]) {
      try {
        return JSON.parse(fenced[1].trim());
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
}

const COMMON_ARRAY_KEYS = ["rows", "items", "data", "results", "records", "tickets", "entries", "values", "list"] as const;

/** Finds the primary tabular array inside a parsed JSON payload. */
export function detectRowsArray(
  parsed: unknown,
  explicitPath?: string,
): { arr: Record<string, unknown>[]; detectedPath: string } | null {
  if (explicitPath && explicitPath.trim()) {
    const target = resolveDotPath(parsed, explicitPath.trim());
    if (Array.isArray(target)) {
      return {
        arr: target.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object" && !Array.isArray(x))),
        detectedPath: explicitPath.trim(),
      };
    }
    if (target && typeof target === "object") {
      return { arr: [target as Record<string, unknown>], detectedPath: explicitPath.trim() };
    }
    return null;
  }

  if (Array.isArray(parsed)) {
    const objs = parsed.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object" && !Array.isArray(x)));
    return objs.length > 0 ? { arr: objs, detectedPath: "" } : null;
  }

  if (parsed && typeof parsed === "object") {
    const rec = parsed as Record<string, unknown>;
    for (const k of COMMON_ARRAY_KEYS) {
      const v = rec[k];
      if (Array.isArray(v)) {
        const objs = v.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object" && !Array.isArray(x)));
        if (objs.length > 0 || v.length === 0) {
          return { arr: objs, detectedPath: k };
        }
      }
    }
    // Check nested data.<key> (e.g. { data: { items: [...] } })
    if (rec.data && typeof rec.data === "object" && !Array.isArray(rec.data)) {
      const inner = detectRowsArray(rec.data);
      if (inner) {
        return { arr: inner.arr, detectedPath: inner.detectedPath ? `data.${inner.detectedPath}` : "data" };
      }
    }
    // First top-level array of objects
    for (const [k, v] of Object.entries(rec)) {
      if (Array.isArray(v) && v.length > 0 && v.some((x) => x && typeof x === "object" && !Array.isArray(x))) {
        const objs = v.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object" && !Array.isArray(x)));
        return { arr: objs, detectedPath: k };
      }
    }
    // Fallback: single flat JSON object -> 1 row
    if (Object.keys(rec).length > 0) {
      return { arr: [rec], detectedPath: "" };
    }
  }
  return null;
}

/** Extracts flat `FetchedRow[]` from a raw MCP tool response text. */
export function extractRowsFromMcpText(
  rawText: string,
  opts?: { dataPath?: string; columnMap?: Record<string, string>; maxRows?: number },
): { ok: true; rows: FetchedRow[]; detectedPath: string } | { ok: false } {
  const parsed = tryParseMcpJson(rawText);
  if (parsed === undefined) return { ok: false };
  const found = detectRowsArray(parsed, opts?.dataPath);
  if (!found) return { ok: false };
  const limit = opts?.maxRows ?? 200_000;
  const slice = found.arr.length > limit ? found.arr.slice(0, limit) : found.arr;
  const rows = slice.map((obj) => flattenObjectRow(obj, opts?.columnMap));
  return { ok: true, rows, detectedPath: found.detectedPath };
}

/**
 * Builds a compact summary of a captured MCP tool payload for the LLM context:
 * - Structured JSON: `captureId`, `detectedDataPath`, `rowCount`, `fields`, and at most 3 sample rows.
 * - Non-JSON text: truncated preview (max 10,000 chars) + `captureId`.
 */
export function summarizeCaptureForLlm(captureId: string, rawText: string): { summary: string; rowCount?: number } {
  const extracted = extractRowsFromMcpText(rawText, { maxRows: 200_000 });
  if (extracted.ok) {
    const fields = new Set<string>();
    for (const r of extracted.rows.slice(0, 50)) {
      for (const k of Object.keys(r)) fields.add(k);
    }
    return {
      rowCount: extracted.rows.length,
      summary: JSON.stringify(
        {
          captureId,
          format: "json",
          detectedDataPath: extracted.detectedPath,
          rowCount: extracted.rows.length,
          fields: [...fields],
          sampleRows: extracted.rows.slice(0, 3),
          note: "Volle Daten wurden serverseitig gespeichert. Rufe commit_dataset mit dieser captureId auf, statt Zeilen manuell abzuschreiben.",
        },
        null,
        2,
      ),
    };
  }

  const MAX_TEXT = 10_000;
  const clipped = rawText.length > MAX_TEXT ? `${rawText.slice(0, MAX_TEXT)}\n…(gekürzt)` : rawText;
  return {
    summary: JSON.stringify({
      captureId,
      format: "text",
      textLength: rawText.length,
      preview: clipped,
    }),
  };
}
