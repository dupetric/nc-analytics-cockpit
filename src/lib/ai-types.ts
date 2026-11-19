/*
 * Client-sichere KI-Konfigurations-Konstanten (kein db/pool – Settings-Komponenten).
 */
export const AI_KINDS = ["openai", "openrouter", "ollama", "anthropic", "custom"] as const;
export type AiKind = (typeof AI_KINDS)[number];

export const AI_TASKS = ["chat", "image", "embeddings", "speech"] as const;
export type AiTask = (typeof AI_TASKS)[number];

export type AiProvider = {
  id: string;
  name: string;
  kind: AiKind;
  baseUrl?: string;
  apiKey?: string;
};

export type AiAssignment = Partial<Record<AiTask, { providerId: string; model: string }>>;

export type AiConfig = {
  providers: AiProvider[];
  assignments: AiAssignment;
};

export function newProviderId(): string {
  return `p_${Math.random().toString(36).slice(2, 10)}`;
}

/** Sentinel anstelle eines echten API-Keys in der API-Anwort/Bearbeitung. */
export const API_KEY_MASK = "••••";
