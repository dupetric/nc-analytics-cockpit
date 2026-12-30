import "server-only";
import { randomBytes } from "node:crypto";
import net from "node:net";
import tls from "node:tls";
import { getConfig } from "@/lib/config";
import { safeFetch } from "@/lib/net/safe-fetch";
import { sanitizeSingleLine, type FormattedAlertDelivery } from "./evaluate";
import type { AlertChannel } from "./types";

/**
 * Security-hardened delivery dispatcher for Scheduled Digests & Threshold Alerts:
 *   - **Webhooks (Slack / MS Teams / Generic JSON):** Sent strictly via `safeFetch`
 *     (Resolve-Verify-Pin DNS pinning, unconditional cloud-metadata block, private-IP
 *     block unless allowlisted via `OUTBOUND_ALLOW_*`, `maxRedirects: 0`, 10s timeout).
 *   - **Email (Zero-Dep Native SMTP/SMTPS/STARTTLS):** Uses admin-configured `SMTP_*`
 *     env vars over `node:net` / `node:tls` with strict CR/LF injection guards.
 */

export function isSmtpConfigured(): boolean {
  const cfg = getConfig();
  return Boolean(cfg.SMTP_HOST && cfg.SMTP_FROM);
}

/** Sends a webhook JSON payload using SSRF-hardened `safeFetch` with redirects disabled. */
export async function deliverWebhook(
  channel: Extract<AlertChannel, { type: "webhook" }>,
  payload: FormattedAlertDelivery,
): Promise<void> {
  if (!channel.url || !/^https?:\/\/.+/.test(channel.url)) {
    throw new Error("Ungültige oder fehlende Webhook-URL.");
  }
  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "user-agent": "Analytics-Cockpit-Alerts/1.0",
  };
  if (channel.authHeader) {
    headers.authorization = sanitizeSingleLine(channel.authHeader);
  }

  const res = await safeFetch(channel.url, {
    method: "POST",
    headers,
    body: JSON.stringify(payload.webhookJson),
    timeoutMs: 10_000,
    maxRedirects: 0,
    maxResponseBytes: 256 * 1024,
  });

  if (res.status < 200 || res.status >= 300) {
    const rawText = await res.text().catch(() => "");
    const snippet = rawText.slice(0, 180).replace(/\s+/g, " ").trim();
    throw new Error(`Webhook antwortete mit HTTP ${res.status}${snippet ? `: ${snippet}` : ""}`);
  }
}

/** Reads one SMTP multi-line reply (`250-...` followed by `250 ...`) from a socket. */
function readSmtpReply(
  socket: net.Socket | tls.TLSSocket,
  timeoutMs: number,
): Promise<{ code: number; line: string; text: string }> {
  return new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("SMTP-Zeitüberschreitung beim Warten auf Serverantwort."));
    }, timeoutMs);

    const onData = (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const lines = buf.split(/\r?\n/);
      // Check if we have a complete final SMTP line (`NNN <text>` without hyphen after 3 digits)
      for (let i = 0; i < lines.length - 1; i++) {
        const line = lines[i]!;
        if (/^\d{3} /.test(line)) {
          cleanup();
          resolve({ code: Number(line.slice(0, 3)), line, text: lines.slice(0, i + 1).join("\n") });
          return;
        }
      }
    };
    const onErr = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onClose = () => {
      cleanup();
      reject(new Error("SMTP-Verbindung unerwartet geschlossen."));
    };
    const cleanup = () => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("error", onErr);
      socket.off("close", onClose);
    };

    socket.on("data", onData);
    socket.on("error", onErr);
    socket.on("close", onClose);
  });
}

async function smtpCommand(
  socket: net.Socket | tls.TLSSocket,
  cmd: string,
  expectedCodes: readonly number[],
  timeoutMs = 10_000,
): Promise<string> {
  const replyPromise = readSmtpReply(socket, timeoutMs);
  socket.write(`${cmd}\r\n`);
  const reply = await replyPromise;
  if (!expectedCodes.includes(reply.code)) {
    throw new Error(`SMTP-Fehler (${reply.code}): ${reply.line.slice(0, 180)}`);
  }
  return reply.text;
}

function extractAddress(raw: string): string {
  const m = /<([^<>]+)>/.exec(raw);
  return sanitizeSingleLine(m ? m[1]! : raw).replace(/[<>]/g, "");
}

function wrapBase64(text: string): string {
  const b64 = Buffer.from(text, "utf8").toString("base64");
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 76) {
    lines.push(b64.slice(i, i + 76));
  }
  return lines.join("\r\n");
}

function buildMimeMessage(opts: {
  from: string;
  recipients: readonly string[];
  subject: string;
  textBody: string;
  htmlBody?: string;
}): string {
  const commonHeaders = [
    `From: ${sanitizeSingleLine(opts.from)}`,
    `To: ${opts.recipients.join(", ")}`,
    `Subject: =?UTF-8?B?${Buffer.from(sanitizeSingleLine(opts.subject), "utf8").toString("base64")}?=`,
    `Date: ${new Date().toUTCString()}`,
    `MIME-Version: 1.0`,
  ];

  if (opts.htmlBody) {
    const boundary = `----=_CockpitBrief_${randomBytes(12).toString("hex")}`;
    return [
      ...commonHeaders,
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
      "",
      `--${boundary}`,
      `Content-Type: text/plain; charset=UTF-8`,
      `Content-Transfer-Encoding: base64`,
      "",
      wrapBase64(opts.textBody.replace(/\r?\n/g, "\r\n")),
      `--${boundary}`,
      `Content-Type: text/html; charset=UTF-8`,
      `Content-Transfer-Encoding: base64`,
      "",
      wrapBase64(opts.htmlBody),
      `--${boundary}--`,
      ".",
    ].join("\r\n");
  }

  const dotStuffedBody = opts.textBody
    .replace(/\r?\n/g, "\r\n")
    .replace(/^\./gm, "..");

  return [
    ...commonHeaders,
    `Content-Type: text/plain; charset=UTF-8`,
    `Content-Transfer-Encoding: 8bit`,
    "",
    dotStuffedBody,
    ".",
  ].join("\r\n");
}

/** Sends a UTF-8 email (RFC 2046 `multipart/alternative` Text + branded HTML) via `SMTP_*` env vars. */
export async function deliverEmail(
  channel: Extract<AlertChannel, { type: "email" }>,
  payload: FormattedAlertDelivery,
): Promise<void> {
  const cfg = getConfig();
  if (!cfg.SMTP_HOST || !cfg.SMTP_FROM) {
    throw new Error("SMTP ist nicht konfiguriert (SMTP_HOST und SMTP_FROM erforderlich).");
  }

  const host = cfg.SMTP_HOST;
  const port = cfg.SMTP_PORT;
  const fromAddr = extractAddress(cfg.SMTP_FROM);
  const recipients = channel.to.map(extractAddress).filter(Boolean);
  if (recipients.length === 0) throw new Error("Keine gültigen E-Mail-Empfänger.");

  let sock: net.Socket | tls.TLSSocket = cfg.SMTP_SECURE
    ? tls.connect({ host, port, servername: host })
    : net.connect({ host, port });

  try {
    await new Promise<void>((resolve, reject) => {
      const onConnect = () => {
        sock.off("error", onErr);
        resolve();
      };
      const onErr = (err: Error) => {
        sock.off("connect", onConnect);
        reject(err);
      };
      sock.once(cfg.SMTP_SECURE ? "secureConnect" : "connect", onConnect);
      sock.once("error", onErr);
    });

    const greeting = await readSmtpReply(sock, 10_000);
    if (greeting.code !== 220) throw new Error(`Unerwartete SMTP-Begrüßung (${greeting.code}).`);

    const ehlo = await smtpCommand(sock, "EHLO analytics-cockpit.local", [250]);

    // Upgrade to TLS via STARTTLS when not already encrypted and supported (or port 587)
    if (!cfg.SMTP_SECURE && (ehlo.toUpperCase().includes("STARTTLS") || port === 587)) {
      await smtpCommand(sock, "STARTTLS", [220]);
      sock = tls.connect({ socket: sock, servername: host });
      await new Promise<void>((resolve, reject) => {
        sock.once("secureConnect", () => resolve());
        sock.once("error", reject);
      });
      await smtpCommand(sock, "EHLO analytics-cockpit.local", [250]);
    }

    if (cfg.SMTP_USER && cfg.SMTP_PASSWORD) {
      const authB64 = Buffer.from(`\u0000${cfg.SMTP_USER}\u0000${cfg.SMTP_PASSWORD}`, "utf8").toString("base64");
      await smtpCommand(sock, `AUTH PLAIN ${authB64}`, [235]);
    }

    await smtpCommand(sock, `MAIL FROM:<${fromAddr}>`, [250]);
    for (const rcpt of recipients) {
      await smtpCommand(sock, `RCPT TO:<${rcpt}>`, [250, 251]);
    }
    await smtpCommand(sock, "DATA", [354]);

    const message = buildMimeMessage({
      from: cfg.SMTP_FROM,
      recipients,
      subject: payload.subject,
      textBody: payload.textBody,
      htmlBody: payload.htmlBody,
    });

    await smtpCommand(sock, message, [250]);
    await smtpCommand(sock, "QUIT", [221]).catch(() => undefined);
  } finally {
    sock.destroy();
  }
}

/** Dispatches a formatted alert payload via its configured channel (webhook or SMTP email). */
export async function deliverAlert(channel: AlertChannel, payload: FormattedAlertDelivery): Promise<void> {
  if (channel.type === "webhook") {
    await deliverWebhook(channel, payload);
    return;
  }
  await deliverEmail(channel, payload);
}
