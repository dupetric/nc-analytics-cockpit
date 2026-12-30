import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { getConfig } from "@/lib/config";

/**
 * SSRF- & DNS-Rebinding-Hardened Outbound HTTP Client (Resolve-Verify-Pin).
 *
 * Used by ALL outbound data connectors (REST API, CSV, Excel, Jira, OAuth2, MCP):
 *  1. Strictly allows only `http:` and `https:` schemes.
 *  2. Resolves DNS once inside the socket `lookup` hook, validates EVERY resolved
 *     IPv4/IPv6 address against private/loopback/metadata/reserved ranges, and
 *     pins the verified IP straight to the TCP/TLS socket (preserving Host + SNI).
 *  3. Unconditionally blocks cloud metadata endpoints (`169.254.169.254`,
 *     `169.254.170.2`, `fd00:ec2::254`, `metadata.google.internal`, `metadata.goog`),
 *     even when `OUTBOUND_ALLOW_CIDRS` or dev mode is enabled.
 *  4. Follows redirects manually (`maxRedirects = 3`), re-running full URL + DNS +
 *     IP validation on every hop and stripping sensitive `Authorization` / `Cookie`
 *     headers on cross-origin redirects.
 */

export class SsrfBlockedError extends Error {
  readonly code = "E_SSRF_BLOCKED";
  constructor(message: string) {
    super(message);
    this.name = "SsrfBlockedError";
  }
}

const ALWAYS_BLOCKED_HOSTS = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "instance-data",
]);

const ALWAYS_BLOCKED_CIDRS = [
  "169.254.169.254/32",
  "169.254.170.2/32",
  "100.100.100.200/32", // Alibaba Cloud metadata
  "fd00:ec2::254/128",  // AWS IPv6 IMDS
];

/** Parses dotted IPv4 into unsigned 32-bit int, or null if invalid. */
function ipv4ToInt(ip: string): number | null {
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

/** Expands IPv6 string (incl. `::` shorthand and IPv4-mapped `::ffff:a.b.c.d`) into 128-bit BigInt. */
function ipv6ToBigInt(raw: string): bigint | null {
  const ip = raw.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  if (!ip.includes(":")) return null;

  // Handle IPv4-mapped suffix like ::ffff:127.0.0.1
  let normalized = ip;
  const lastColon = ip.lastIndexOf(":");
  const tail = ip.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = ipv4ToInt(tail);
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    normalized = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (missing < 0) return null;

  const groups = [...left, ...Array<string>(missing).fill("0"), ...right];
  if (groups.length !== 8) return null;

  let acc = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    acc = (acc << 16n) | BigInt(parseInt(g, 16));
  }
  return acc;
}

/** Checks whether `ip` belongs to an IPv4 or IPv6 CIDR (e.g. `10.0.0.0/8`, `fe80::/10`). */
export function ipMatchesCidr(ip: string, cidr: string): boolean {
  const slash = cidr.indexOf("/");
  if (slash <= 0) return ip.toLowerCase() === cidr.trim().toLowerCase();
  const netStr = cidr.slice(0, slash).trim();
  const prefix = Number(cidr.slice(slash + 1).trim());
  if (!Number.isInteger(prefix) || prefix < 0) return false;

  const v4Ip = ipv4ToInt(ip);
  const v4Net = ipv4ToInt(netStr);
  if (v4Ip !== null && v4Net !== null) {
    if (prefix > 32) return false;
    if (prefix === 0) return true;
    const mask = (0xffffffff << (32 - prefix)) >>> 0;
    return (v4Ip & mask) === (v4Net & mask);
  }

  const v6Ip = ipv6ToBigInt(ip);
  const v6Net = ipv6ToBigInt(netStr);
  if (v6Ip !== null && v6Net !== null) {
    if (prefix > 128) return false;
    if (prefix === 0) return true;
    const shift = BigInt(128 - prefix);
    return (v6Ip >> shift) === (v6Net >> shift);
  }
  return false;
}

/**
 * Normalizes IPv6 brackets/zone IDs and extracts the underlying IPv4 from any
 * IPv4-mapped IPv6 form (compressed or expanded, e.g. `0:0:0:0:0:ffff:a9fe:a9fe`
 * or `::ffff:127.0.0.1` -> `127.0.0.1`).
 */
function unwrapMappedIpv4(rawIp: string): string {
  const cleaned = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  if (net.isIPv4(cleaned)) return cleaned;
  const v6 = ipv6ToBigInt(cleaned);
  if (v6 !== null && (v6 >> 32n) === 0xffffn) {
    const v4 = v6 & 0xffffffffn;
    return `${(v4 >> 24n) & 0xffn}.${(v4 >> 16n) & 0xffn}.${(v4 >> 8n) & 0xffn}.${v4 & 0xffn}`;
  }
  return cleaned;
}

export type IpPolicyOptions = {
  /** Allow loopback (`127.0.0.0/8`, `::1`, `localhost`). MUST be false in production. */
  allowLocalhost?: boolean;
  /** Explicit allowlisted hostnames (e.g. `jira.internal.corp`). */
  allowHosts?: readonly string[];
  /** Explicit allowlisted CIDR blocks (e.g. `10.20.0.0/16`). */
  allowCidrs?: readonly string[];
};

/**
 * Classifies a resolved IP address and returns an error reason if blocked, or `null` if permitted.
 * Cloud metadata IPs (`169.254.169.254`, etc.) are ALWAYS blocked regardless of allowlists.
 */
export function checkResolvedIp(rawIp: string, hostname: string, opts: IpPolicyOptions = {}): string | null {
  const ip = unwrapMappedIpv4(rawIp);
  const lowerHost = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");

  if (ALWAYS_BLOCKED_HOSTS.has(lowerHost) || ALWAYS_BLOCKED_CIDRS.some((c) => ipMatchesCidr(ip, c))) {
    return `SSRF-Schutz: Cloud-Metadaten-Adresse „${ip || rawIp}“ ist immer gesperrt.`;
  }

  if (!net.isIP(ip)) {
    return `SSRF-Schutz: Ungültige Zieladresse „${rawIp}“.`;
  }

  // Link-local metadata subnet (169.254.0.0/16) and IPv6 link-local (fe80::/10) are unconditionally blocked
  if (ipMatchesCidr(ip, "169.254.0.0/16") || ipMatchesCidr(ip, "fe80::/10")) {
    return `SSRF-Schutz: Link-Local-/Metadaten-Adresse „${ip}“ ist gesperrt.`;
  }

  // Unspecified / broadcast / multicast always blocked (all expanded & compressed IPv6 forms via CIDR)
  if (
    ipMatchesCidr(ip, "0.0.0.0/8") ||
    ipMatchesCidr(ip, "224.0.0.0/4") ||
    ipMatchesCidr(ip, "240.0.0.0/4") ||
    ipMatchesCidr(ip, "::/128") ||
    ipMatchesCidr(ip, "ff00::/8")
  ) {
    return `SSRF-Schutz: Reservierte Zieladresse „${ip}“ ist nicht erlaubt.`;
  }

  // Loopback check (catches 127.0.0.0/8, ::1, 0:0:0:0:0:0:0:1, ::ffff:127.0.0.1, etc.)
  const isLoopback = ipMatchesCidr(ip, "127.0.0.0/8") || ipMatchesCidr(ip, "::1/128");
  if (isLoopback) {
    const allowedByCidr = (opts.allowCidrs ?? []).some((c) => ipMatchesCidr(ip, c));
    if (opts.allowLocalhost || allowedByCidr) return null;
    return `SSRF-Schutz: Loopback-Ziel „${ip}“ ist im Produktivbetrieb gesperrt.`;
  }

  // Deprecated IPv4-compatible IPv6 range (::/96 other than :: and ::1 already handled above)
  if (ipMatchesCidr(ip, "::/96")) {
    return `SSRF-Schutz: Reservierte Zieladresse „${ip}“ ist nicht erlaubt.`;
  }

  // Private / internal network check (RFC1918, CGNAT, IPv6 ULA)
  const isPrivate =
    ipMatchesCidr(ip, "10.0.0.0/8") ||
    ipMatchesCidr(ip, "172.16.0.0/12") ||
    ipMatchesCidr(ip, "192.168.0.0/16") ||
    ipMatchesCidr(ip, "100.64.0.0/10") ||
    ipMatchesCidr(ip, "fc00::/7");

  if (isPrivate) {
    const allowedByHost = (opts.allowHosts ?? []).some((h) => h.toLowerCase() === lowerHost);
    const allowedByCidr = (opts.allowCidrs ?? []).some((c) => ipMatchesCidr(ip, c));
    if (allowedByHost || allowedByCidr) return null;
    return `SSRF-Schutz: Private/interne Adresse „${ip}“ (${hostname}) ist nicht freigegeben (siehe OUTBOUND_ALLOW_CIDRS / OUTBOUND_ALLOW_HOSTS).`;
  }

  return null;
}

/** Validates URL syntax, scheme (`http`/`https`), and pre-DNS host/IP rules. */
export function validateOutboundUrl(rawUrl: string, opts: IpPolicyOptions = {}): { ok: true; url: URL } | { ok: false; error: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, error: `Ungültige URL: „${rawUrl}“.` };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: `Nur HTTP(S)-Endpunkte sind erlaubt (erhalten: „${parsed.protocol}“).` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "Zugangsdaten direkt in der URL sind nicht erlaubt – bitte Auth-Felder nutzen." };
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!host) return { ok: false, error: "Hostname fehlt in der URL." };
  if (ALWAYS_BLOCKED_HOSTS.has(host)) {
    return { ok: false, error: `SSRF-Schutz: Host „${host}“ ist gesperrt.` };
  }
  if ((host === "localhost" || host.endsWith(".localhost")) && !opts.allowLocalhost) {
    return { ok: false, error: "SSRF-Schutz: „localhost“ ist im Produktivbetrieb gesperrt." };
  }
  if (net.isIP(host)) {
    const err = checkResolvedIp(host, host, opts);
    if (err) return { ok: false, error: err };
  }
  return { ok: true, url: parsed };
}

/** Default policy loaded from validated `getConfig()`. Never allows localhost in production. */
export function defaultOutboundPolicy(overrides?: IpPolicyOptions): IpPolicyOptions {
  let allowHosts: string[] = [];
  let allowCidrs: string[] = [];
  let allowLocalhost = false;
  try {
    const cfg = getConfig();
    allowHosts = cfg.OUTBOUND_ALLOW_HOSTS;
    allowCidrs = cfg.OUTBOUND_ALLOW_CIDRS;
    allowLocalhost = cfg.ALLOW_LOCAL_SOURCE_FILES;
  } catch {
    // Standalone CLI tests without SESSION_SECRET fall back to strict safe defaults
    allowLocalhost = process.env.NODE_ENV !== "production";
  }
  return {
    allowLocalhost: overrides?.allowLocalhost ?? allowLocalhost,
    allowHosts: overrides?.allowHosts ?? allowHosts,
    allowCidrs: overrides?.allowCidrs ?? allowCidrs,
  };
}

export type SafeFetchOptions = {
  method?: "GET" | "POST" | "PUT" | "HEAD" | "DELETE";
  headers?: Record<string, string>;
  body?: string | Buffer;
  timeoutMs?: number;
  maxRedirects?: number;
  maxResponseBytes?: number;
  signal?: AbortSignal;
  policy?: IpPolicyOptions;
};

export type SafeFetchResponse = {
  ok: boolean;
  status: number;
  statusText: string;
  url: string;
  headers: Headers;
  buffer(): Promise<Buffer>;
  text(): Promise<string>;
  json<T = unknown>(): Promise<T>;
};

const MAX_DEFAULT_REDIRECTS = 3;

function sendPinnedRequest(
  target: URL,
  opts: SafeFetchOptions,
  policy: IpPolicyOptions,
): Promise<{ status: number; statusText: string; headers: http.IncomingHttpHeaders; chunks: Buffer[] }> {
  return new Promise((resolve, reject) => {
    const isHttps = target.protocol === "https:";
    const timeoutMs = Math.max(1_000, opts.timeoutMs ?? 15_000);
    const maxBytes = opts.maxResponseBytes ?? 67_108_864;

    // Resolve-Verify-Pin custom DNS lookup directly inside Node's socket setup
    const lookup: http.AgentOptions["lookup"] = (hostname, lookupOpts, cb) => {
      const wantAll = Boolean(typeof lookupOpts === "object" && lookupOpts && "all" in lookupOpts && lookupOpts.all);
      dns.lookup(hostname, { all: true, verbatim: true }, (err, addresses) => {
        if (err) {
          cb(err, "", 4);
          return;
        }
        if (!addresses || addresses.length === 0) {
          cb(new Error(`DNS-Auflösung für „${hostname}“ lieferte keine Adresse.`), "", 4);
          return;
        }
        for (const entry of addresses) {
          const reason = checkResolvedIp(entry.address, hostname, policy);
          if (reason) {
            cb(new SsrfBlockedError(reason), "", 4);
            return;
          }
        }
        if (wantAll) {
          (cb as unknown as (e: null, addrs: dns.LookupAddress[]) => void)(null, addresses);
        } else {
          const first = addresses[0]!;
          cb(null, first.address, first.family);
        }
      });
    };

    const reqHeaders: Record<string, string> = { ...(opts.headers ?? {}) };
    let bodyBuf: Buffer | undefined;
    if (opts.body !== undefined) {
      bodyBuf = Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(opts.body, "utf8");
      if (!Object.keys(reqHeaders).some((k) => k.toLowerCase() === "content-length")) {
        reqHeaders["content-length"] = String(bodyBuf.byteLength);
      }
    }

    const cleanTargetHost = target.hostname.replace(/^\[|\]$/g, "");
    const reqOptions: https.RequestOptions = {
      protocol: target.protocol,
      hostname: cleanTargetHost,
      port: target.port || (isHttps ? 443 : 80),
      path: `${target.pathname}${target.search}`,
      method: opts.method ?? "GET",
      headers: reqHeaders,
      lookup,
      timeout: timeoutMs,
      ...(isHttps ? { servername: net.isIP(cleanTargetHost) ? undefined : cleanTargetHost } : {}),
    };

    if (opts.signal?.aborted) {
      reject(opts.signal.reason instanceof Error ? opts.signal.reason : new Error("Aborted"));
      return;
    }

    const transport = isHttps ? https : http;
    let settled = false;
    let onAbort: (() => void) | undefined;
    const cleanupSignal = () => {
      if (opts.signal && onAbort) {
        opts.signal.removeEventListener("abort", onAbort);
      }
    };
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      fn();
    };

    const req = transport.request(reqOptions, (res) => {
      const chunks: Buffer[] = [];
      let total = 0;
      res.on("data", (chunk: Buffer) => {
        total += chunk.byteLength;
        if (total > maxBytes) {
          req.destroy();
          done(() =>
            reject(
              new Error(`Die Antwort überschreitet das Größenlimit (${Math.round(maxBytes / (1024 * 1024))} MB).`),
            ),
          );
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => {
        done(() =>
          resolve({
            status: res.statusCode ?? 0,
            statusText: res.statusMessage ?? "",
            headers: res.headers,
            chunks,
          }),
        );
      });
      res.on("error", (err) => done(() => reject(err)));
    });

    req.on("timeout", () => {
      req.destroy(new Error(`Zeitüberschreitung nach ${timeoutMs} ms.`));
    });
    req.on("error", (err) => done(() => reject(err)));

    if (opts.signal) {
      onAbort = () => {
        const reason = opts.signal?.reason instanceof Error ? opts.signal.reason : new Error("Aborted");
        req.destroy(reason);
      };
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

/**
 * Performs an SSRF-hardened, DNS-pinned HTTP(S) request with manual redirect validation.
 */
export async function safeFetch(rawUrl: string, opts: SafeFetchOptions = {}): Promise<SafeFetchResponse> {
  const policy = defaultOutboundPolicy(opts.policy);
  const maxRedirects = opts.maxRedirects ?? MAX_DEFAULT_REDIRECTS;

  let currentUrlStr = rawUrl;
  let currentMethod = opts.method ?? "GET";
  let currentHeaders: Record<string, string> = { ...(opts.headers ?? {}) };
  let currentBody = opts.body;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const check = validateOutboundUrl(currentUrlStr, policy);
    if (!check.ok) {
      throw new SsrfBlockedError(check.error);
    }

    const res = await sendPinnedRequest(
      check.url,
      { ...opts, method: currentMethod, headers: currentHeaders, body: currentBody },
      policy,
    );

    const isRedirect = res.status >= 300 && res.status < 400 && typeof res.headers.location === "string";
    if (isRedirect) {
      if (hop >= maxRedirects) {
        throw new Error(`Zu viele HTTP-Weiterleitungen (max. ${maxRedirects}).`);
      }
      const nextUrl = new URL(res.headers.location as string, check.url);
      // Strip sensitive auth/cookie headers if redirecting across origins
      if (nextUrl.origin !== check.url.origin) {
        const cleaned: Record<string, string> = {};
        for (const [k, v] of Object.entries(currentHeaders)) {
          const lk = k.toLowerCase();
          if (lk === "authorization" || lk === "cookie" || lk === "x-api-key") continue;
          cleaned[k] = v;
        }
        currentHeaders = cleaned;
      }
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && currentMethod === "POST")) {
        currentMethod = "GET";
        currentBody = undefined;
      }
      currentUrlStr = nextUrl.toString();
      continue;
    }

    const webHeaders = new Headers();
    for (const [k, v] of Object.entries(res.headers)) {
      if (Array.isArray(v)) {
        for (const item of v) webHeaders.append(k, item);
      } else if (v !== undefined) {
        webHeaders.set(k, v);
      }
    }
    const buf = Buffer.concat(res.chunks);

    return {
      ok: res.status >= 200 && res.status < 300,
      status: res.status,
      statusText: res.statusText,
      url: check.url.toString(),
      headers: webHeaders,
      async buffer() {
        return buf;
      },
      async text() {
        return buf.toString("utf8");
      },
      async json<T = unknown>() {
        return JSON.parse(buf.toString("utf8")) as T;
      },
    };
  }

  throw new Error("Zu viele HTTP-Weiterleitungen.");
}
