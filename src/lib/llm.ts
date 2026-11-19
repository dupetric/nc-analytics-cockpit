import OpenAI from "openai";
import type {
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from "openai/resources/chat/completions";
import { getConfig } from "./config";
import type { ToolProvider } from "./tidi";

let llm: { key: string; client: OpenAI } | undefined;
let effective: { baseUrl: string; apiKey: string } | undefined;

/** Switches the chat connection (set by the request path from the AI settings, else env). */
export function setLlmConnection(conn?: { baseUrl: string; apiKey: string }): void {
  effective = conn;
  llm = undefined; // rebuild with the new connection
}

/** LLM chat client via the OpenAI-compatible API. Connection from setLlmConnection() or env (LLM_*) defaults. */
export function getLlm(): OpenAI {
  const cfg = getConfig();
  const baseUrl = effective?.baseUrl ?? cfg.LLM_BASE_URL;
  const apiKey = effective?.apiKey ?? cfg.LLM_API_KEY;
  if (!apiKey) throw new Error("Kein LLM konfiguriert (LLM_API_KEY oder KI-Einstellungen)");
  const key = `${baseUrl}|${apiKey}`;
  if (!llm || llm.key !== key) {
    llm = { key, client: new OpenAI({ baseURL: baseUrl, apiKey, timeout: 180_000, maxRetries: 2 }) };
  }
  return llm.client;
}

export type AgentOptions = {
  model: string;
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

    const res = await getLlm().chat.completions.create(params);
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
      const res2 = await getLlm().chat.completions.create(fix);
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
