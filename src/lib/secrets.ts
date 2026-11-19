import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { getConfig } from "./config";

/*
 * Secret encryption at rest (AES-256-GCM) for API keys and similar secrets in the
 * settings table. The key is derived from SECRETS_ENCRYPTION_KEY (fallback: SESSION_SECRET).
 * Stored format: enc:v1:<iv b64url>:<authTag b64url>:<ciphertext b64url>
 */

function key(): Buffer {
  const cfg = getConfig();
  const src = cfg.SECRETS_ENCRYPTION_KEY || cfg.SESSION_SECRET;
  return createHash("sha256").update(src).digest();
}

export function encryptSecret(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString("base64url")}:${tag.toString("base64url")}:${enc.toString("base64url")}`;
}

export function isEncrypted(blob: string): boolean {
  return blob.startsWith("enc:v1:");
}

/** Decrypts a stored secret. Returns null when the blob is not recognised or cannot be decrypted. */
export function decryptSecret(blob: string): string | null {
  const parts = blob.split(":");
  if (parts.length !== 5 || parts[0] !== "enc" || parts[1] !== "v1") return null;
  try {
    const iv = Buffer.from(parts[2], "base64url");
    const tag = Buffer.from(parts[3], "base64url");
    const data = Buffer.from(parts[4], "base64url");
    const decipher = createDecipheriv("aes-256-gcm", key(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}
