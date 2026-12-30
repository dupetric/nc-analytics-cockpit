import OpenAI from "openai";
import type {
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from "openai/resources/chat/completions";
import { getConfig } from "./config";
import type { ToolProvider } from "./tidi";

export type LlmConnection = { baseUrl: string; apiKey: string };

const clients = new Map<string, OpenAI>();
let effective: LlmConnection | undefined;

/**
 * @deprecated Pass `connection` directly to `getLlm(connection)` or `runAgent({ connection, ... })`
 * to avoid cross-request global state races.
 */
export function setLlmConnection(conn?: LlmConnection): void {
  effective = conn;
}

/**
 * LLM chat client via the OpenAI-compatible API.
 * Uses the explicit `connection` when given, falling back to `setLlmConnection()` or env (`LLM_*`) defaults.
 * Clients are cached per `baseUrl|apiKey` so concurrent requests with different connections never interfere.
 */
export function getLlm(connection?: LlmConnection): OpenAI {
  const cfg = getConfig();
  const baseUrl = connection?.baseUrl ?? effective?.baseUrl ?? cfg.LLM_BASE_URL;
  const apiKey = connection?.apiKey ?? effective?.apiKey ?? cfg.LLM_API_KEY;
  if (!apiKey) throw new Error("Kein LLM konfiguriert (LLM_API_KEY oder KI-Einstellungen)");
  const key = `${baseUrl}|${apiKey}`;
  let client = clients.get(key);
  if (!client) {
    if (clients.size >= 16) clients.clear();
    client = new OpenAI({ baseURL: baseUrl, apiKey, timeout: 180_000, maxRetries: 2 });
    clients.set(key, client);
  }
  return client;
}

/* ── Multimodal-Schutz ─────────────────────────────────────────────────────
 *
 * Verhindert, dass Bild-/Medieninhalte (image_url / input_image) an ein
 * Modell gehen, das keine Bilder akzeptiert. Tritt eine solche Übergabe auf,
 * greift die Guard vor dem Provider-Aufruf und gibt eine deutsche Meldung
 * zurück – statt des Provider-Fehlers „<model> is not a multimodal model“.
 * Nur Modelle, die als multimodal erkannt werden, dürfen Bild-Content tragen.
 */

/** Modelle bzw. Namensfragmente, die bekanntermaßen Bild-Eingaben unterstützen. */
const MULTIMODAL_HINTS = [
  "gpt-4o", "gpt-4.1", "gpt-4.5", "gpt-4-vision", "gpt-5",
  "claude-3", "claude-4",
  "gemini",
  "llava", "internvl", "pixtral", "qwen-vl", "qwen2-vl", "qwen2.5-vl",
  "llama-3.2-vision", "llama-4", "minicpm-v", "phi-3-vision", "phi-4-multimodal",
  "vision", "multimodal",
];

/** Heuristische Erkennung: minimierte Normierung + Hinweisliste + VL-/Vision-Suffixe. */
export function isMultimodalModel(model: string): boolean {
  const m = (model ?? "").toLowerCase().trim();
  if (!m) return false;
  const norm = m.toLowerCase().replace(/[-_]+/g, "");
  for (const hint of MULTIMODAL_HINTS) {
    if (norm.includes(hint.toLowerCase().replace(/[-_]+/g, ""))) return true;
  }
  // Suffix-Konventionen (…-vl, …-vision) und Bild-Varianten-Suffixe.
  return /(^|[./_\-])(vl|vision|vq|multimodal)$/.test(m) || /vl$/.test(norm);
}

export type GuardResult = { ok: true } | { ok: false; error: string };

function contentParts(content: ChatCompletionMessageParam["content"]): { type?: string }[] | null {
  if (Array.isArray(content)) return content as { type?: string }[];
  return null;
}

function hasMediaContent(msg: ChatCompletionMessageParam): boolean {
  const parts = contentParts(msg.content);
  if (!parts) return false;
  return parts.some((p) => p.type === "image_url" || p.type === "input_image" || p.type === "image" || p.type === "file");
}

/**
 * Validiert einen Nachrichtenverlauf gegen das Modell: Bild-/Medieninhalte
 * sind nur erlaubt, wenn `isMultimodalModel(model)`. Wirft sonst einen
 * deutschen Fehler, der die Provider-Meldung „… is not a multimodal model“
 * verhindert. Aufruf direkt vor jedem `chat.completions.create`.
 */
export function guardMessageMedia(model: string, messages: ChatCompletionMessageParam[]): GuardResult {
  if (isMultimodalModel(model)) return { ok: true };
  for (const msg of messages) {
    if (hasMediaContent(msg)) {
      return {
        ok: false,
        error: `Das konfigurierte Modell „${model}“ unterstützt keine Bilder (kein multimodales Modell). Bitte ein multimodales Modell wählen oder den Bildinhalt entfernen („${model} is not a multimodal model“ wurde verhindert).`,
      };
    }
  }
  return { ok: true };
}

export type AgentOptions = {
  model: string;
  /** Explicit LLM connection (baseUrl + apiKey) so concurrent requests stay isolated. */
  connection?: LlmConnection;
  /** netcup reasoning level (none | low | medium | high | xhigh | max, model-dependent) */
  reasoning?: string;
  system: string;
  prompt: string;
  tools: ToolProvider;
  maxSteps?: number;
  /** Ask for a JSON object as the final answer */
  json?: boolean;
  /** Called for every tool call, e.g. for audit logging */
  onToolCall?: (name: string, args: Record<string, unknown>) => void;
  /** Called with every successful tool result (the text the model gets) */
  onToolResult?: (name: string, result: string) => void;
  /**
   * Tool choice for the FIRST round: "required" = the model must call some tool before it
   * may answer, or the name of one tool it must call. Later rounds are "auto".
   * Without it the model sometimes answered from thin air instead of fetching data.
   */
  firstToolChoice?: "required" | { name: string };
};

/**
 * Minimal tool-use loop: the model calls TiDi tools until it can answer.
 * Returns the final assistant message content.
 */
export async function runAgent(o: AgentOptions): Promise<string> {
  const defs = await o.tools.listTools();
  const tools: ChatCompletionTool[] = defs.map((t) => ({
    type: "function",
    function: { name: t.name, description: t.description, parameters: t.inputSchema },
  }));
  const messages: ChatCompletionMessageParam[] = [
    { role: "system", content: o.system },
    { role: "user", content: o.prompt },
  ];
  const maxSteps = o.maxSteps ?? 8;

  for (let step = 0; step <= maxSteps; step++) {
    const lastStep = step === maxSteps;
    const forced = step === 0 && o.firstToolChoice;
    const toolChoice: ChatCompletionCreateParamsNonStreaming["tool_choice"] = !forced
      ? "auto"
      : forced === "required"
        ? "required"
        : { type: "function", function: { name: forced.name } };
    const params: ChatCompletionCreateParamsNonStreaming = {
      model: o.model,
      messages,
      ...(tools.length && !lastStep ? { tools, tool_choice: toolChoice } : {}),
      // JSON mode only once no more tools are offered – some models can't combine both
      ...(o.json && (lastStep || !tools.length) ? { response_format: { type: "json_object" as const } } : {}),
    };
    // Not in the OpenAI type for all levels, but passed through by the gateway.
    if (o.reasoning) Object.assign(params, { reasoning_effort: o.reasoning });

    const mediaGuard = guardMessageMedia(o.model, messages);
    if (!mediaGuard.ok) throw new Error(mediaGuard.error);

    const res = await getLlm(o.connection).chat.completions.create(params);
    const msg = res.choices[0]?.message;
    if (!msg) throw new Error("Leere Antwort vom LLM");

    if (!msg.tool_calls?.length) {
      const content = msg.content ?? "";
      if (!o.json || isJsonObject(content)) return content;
      // Answered in prose although JSON was asked for – one cheap reformatting pass, no tools.
      messages.push({ role: "assistant", content });
      messages.push({ role: "user", content: "Gib genau diese Antwort jetzt ausschließlich als JSON-Objekt im verlangten Format aus." });
      const fix: ChatCompletionCreateParamsNonStreaming = { model: o.model, messages, response_format: { type: "json_object" } };
      if (o.reasoning) Object.assign(fix, { reasoning_effort: o.reasoning });
      const fixGuard = guardMessageMedia(o.model, messages);
      if (!fixGuard.ok) throw new Error(fixGuard.error);
      const res2 = await getLlm(o.connection).chat.completions.create(fix);
      return res2.choices[0]?.message.content ?? content;
    }

    messages.push({ role: "assistant", content: msg.content ?? "", tool_calls: msg.tool_calls });
    for (const call of msg.tool_calls) {
      let content: string;
      try {
        const args = call.function.arguments ? (JSON.parse(call.function.arguments) as Record<string, unknown>) : {};
        o.onToolCall?.(call.function.name, args);
        content = await o.tools.callTool(call.function.name, args);
        o.onToolResult?.(call.function.name, content);
      } catch (err) {
        content = `Fehler beim Tool-Aufruf: ${err instanceof Error ? err.message : String(err)}`;
      }
      messages.push({ role: "tool", tool_call_id: call.id, content });
    }
  }
  throw new Error("Zu viele Tool-Aufrufe ohne Ergebnis");
}

function isJsonObject(text: string): boolean {
  try {
    return typeof parseJsonObject(text) === "object";
  } catch {
    return false;
  }
}

/** Parses a JSON object from model output, tolerating ```json fences. */
export function parseJsonObject(text: string): unknown {
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/, "");
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error("Keine JSON-Antwort");
  return JSON.parse(trimmed.slice(start, end + 1));
}
