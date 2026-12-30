import { mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "./atomic-write";
import { getPool, isDatabaseConfigured, query } from "./db/pool";
import { getConfig } from "./config";
import { decryptSecret, encryptSecret, isEncrypted } from "./secrets";
import { AI_KINDS, AI_TASKS, type AiConfig } from "./ai-types";

export { AI_KINDS, AI_TASKS, newProviderId, type AiConfig, type AiKind, type AiTask, type AiProvider, type AiAssignment } from "./ai-types";

/*
 * KI-Provider-Konfiguration (LLMs wie in shiryo in den KI-Einstellungen pflegbar,
 * netcup LLM nur ein möglicher Anbieter). Persistiert in settings['ai'] (jsonb)
 * bzw. SETTINGS_DIR/ai.json ohne DB; Env (LLM_*) dient als Fallback.
 */

const EMPTY: AiConfig = { providers: [], assignments: {} };

function aiFile(): string {
  return path.resolve(process.cwd(), getConfig().SETTINGS_DIR, "ai.json");
}

function parseAiConfig(raw: unknown): AiConfig {
  const v = raw as Partial<AiConfig> | undefined;
  if (!v || typeof v !== "object") return EMPTY;
  const providers = Array.isArray(v.providers)
    ? (v.providers
        .filter(
          (p): p is NonNullable<AiConfig["providers"]>[number] =>
            !!p &&
            typeof p === "object" &&
            typeof (p as { id?: unknown }).id === "string" &&
            typeof (p as { name?: unknown }).name === "string",
        )
        .map((p) => {
          const apiKey = typeof p.apiKey === "string" && p.apiKey ? p.apiKey : undefined;
          return {
            id: p.id,
            name: p.name,
            kind: p.kind,
            baseUrl: p.baseUrl,
            // Gespeicherte (verschlüsselte) Keys werden für die Laufzeit entschlüsselt.
            apiKey: apiKey ? (isEncrypted(apiKey) ? decryptSecret(apiKey) ?? apiKey : apiKey) : undefined,
          };
        }) as AiConfig["providers"])
    : [];
  const assignments: AiConfig["assignments"] = {};
  for (const task of AI_TASKS) {
    const a = v.assignments?.[task];
    if (a && typeof a === "object" && typeof (a as { providerId?: unknown }).providerId === "string") {
      assignments[task] = {
        providerId: a.providerId,
        model: typeof (a as { model?: unknown }).model === "string" ? (a as { model: string }).model : "",
      };
    }
  }
  return { providers, assignments };
}

export async function loadAiConfig(): Promise<AiConfig> {
  try {
    if (isDatabaseConfigured()) {
      const rows = await query<{ value: unknown }>(`SELECT value FROM settings WHERE key = 'ai'`);
      return parseAiConfig(rows[0]?.value);
    }
    const raw = JSON.parse(await readFile(aiFile(), "utf8")) as unknown;
    return parseAiConfig(raw);
  } catch {
    return EMPTY;
  }
}

export async function saveAiConfig(config: AiConfig): Promise<void> {
  const clean: AiConfig = {
    providers: config.providers.map((p) => ({
      id: p.id,
      name: p.name.trim(),
      kind: (AI_KINDS as readonly string[]).includes(p.kind) ? p.kind : "custom",
      baseUrl: p.baseUrl?.trim() || undefined,
      // Keys werden at rest verschlüsselt abgelegt.
      apiKey: p.apiKey?.trim() ? (isEncrypted(p.apiKey) ? p.apiKey : encryptSecret(p.apiKey.trim())) : undefined,
    })),
    assignments: {},
  };
  for (const task of AI_TASKS) {
    const a = config.assignments?.[task];
    if (a && clean.providers.some((p) => p.id === a.providerId)) {
      clean.assignments[task] = { providerId: a.providerId, model: a.model?.trim() || "" };
    }
  }
  const value = JSON.stringify(clean);
  if (isDatabaseConfigured()) {
    await getPool().query(
      `INSERT INTO settings (key, value, updated_at) VALUES ('ai', $1, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [value],
    );
    return;
  }
  const file = aiFile();
  await mkdir(path.dirname(file), { recursive: true });
  await writeFileAtomic(file, value);
}

/** Clears persisted AI provider overrides so env defaults (`LLM_*`) apply again. */
export async function resetAiConfig(): Promise<void> {
  if (isDatabaseConfigured()) {
    await getPool().query(`DELETE FROM settings WHERE key = 'ai'`);
    return;
  }
  await rm(aiFile(), { force: true });
}

export type AiChatConnection = { baseUrl: string; apiKey: string; model: string };

/**
 * Effective chat connection: configured provider (task "chat") if any,
 * otherwise the env defaults (LLM_*). Non-chat tasks are stored but not yet used.
 */
export async function getChatConnection(): Promise<AiChatConnection> {
  const cfg = getConfig();
  const ai = await loadAiConfig();
  const chat = ai.assignments.chat;
  const provider = chat ? ai.providers.find((p) => p.id === chat.providerId) : undefined;
  if (chat && provider && (provider.apiKey || chat.model)) {
    return {
      baseUrl: provider.baseUrl || cfg.LLM_BASE_URL,
      apiKey: provider.apiKey || cfg.LLM_API_KEY || "",
      model: chat.model || cfg.LLM_MODEL_ASK,
    };
  }
  return { baseUrl: cfg.LLM_BASE_URL, apiKey: cfg.LLM_API_KEY || "", model: cfg.LLM_MODEL_ASK };
}
