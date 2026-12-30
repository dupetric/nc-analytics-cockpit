/**
 * AI report chat: the multi-turn generation. One `runAgent` pass over the
 * conversation; when the answer is not valid JSON or the analysis does not fit
 * the cubes, EXACTLY ONE repair attempt runs with the German validation errors
 * fed back. After a failed repair the answer is returned WITHOUT an analysis –
 * an invalid one is never handed out.
 *
 * Server-only: `runAgent` talks to the LLM gateway.
 */
import "server-only";
import { CUBES, getCube } from "@/lib/cube/cubes";
import { cubeQueryError, parseAnyCubeQuery } from "@/lib/cube/query";
import { getChatConnection } from "@/lib/ai-config";
import { getConfig } from "@/lib/config";
import { parseJsonObject, runAgent } from "@/lib/llm";
import { CHART_KINDS, isChartKind, type AnyAnalysis } from "@/lib/report/editor/builder/spec";
import { createReportAiTools } from "./tools";

export type AiChatMessage = { role: "user" | "assistant"; content: string };

export type AiChatResult = {
  /** German answer for the chat. */
  reply: string;
  /** Present only when a (re)generated, fully validated analysis (v1 or v2) belongs to the answer. */
  analysis?: AnyAnalysis;
};

type Interpretation =
  | { ok: true; reply: string; analysis?: AnyAnalysis }
  | { ok: false; errors: string[] };

/** The user messages (+ the current analysis, when the route was given a slug). */
function conversationPrompt(messages: AiChatMessage[], current: AnyAnalysis | null | undefined): string {
  const lines: string[] = ["Konversation mit dem Nutzer (fortlaufend):"];
  for (const m of messages) lines.push(`${m.role === "user" ? "Nutzer" : "Assistent"}: ${m.content}`);
  if (current) {
    lines.push(
      "",
      "Der Report enthält aktuell genau diese Analyse (JSON, Form Analysis):",
      JSON.stringify(current),
      "Änderungen beziehen sich auf diese Analyse; eine neue Analyse ersetzt die alte vollständig.",
    );
  }
  return lines.join("\n");
}

/**
 * Validates one model-supplied `analysis` against the cube registry – the
 * mirror of `analysisError` in `spec.ts`: the cube must exist, the chart kind
 * must be a known `ChartKind`, the query must parse as `CubeQuery` and must fit
 * the cube (`cubeQueryError` null). German error, or the normalized analysis.
 */
function validateAnalysis(a: Record<string, unknown>): { analysis?: AnyAnalysis; error?: string } {
  const cubeId = typeof a.cube === "string" ? a.cube : "";
  if (!cubeId) return { error: 'Die Analyse braucht das Feld "cube" (ein Cube-Schlüssel aus der Liste).' };
  const cube = getCube(cubeId);
  if (!cube) return { error: `Unbekannter Cube "${cubeId}". Verfügbare Cubes: ${CUBES.map((c) => c.id).join(", ")}.` };

  const chart = typeof a.chart === "string" ? a.chart : "";
  if (!isChartKind(chart)) {
    return { error: `Unbekannter Chart-Typ "${chart}". Mögliche Werte: ${CHART_KINDS.join(", ")}.` };
  }

  const q = parseAnyCubeQuery(a.query);
  if (!q.ok) return { error: `Die Abfrage (query) ist ungültig: ${q.error}` };
  const queryError = cubeQueryError(cube, q.query);
  if (queryError) return { error: `Die Abfrage passt nicht zum Cube "${cube.id}": ${queryError}` };

  const title = typeof a.title === "string" && a.title.trim() ? a.title.trim() : undefined;
  const description = typeof a.description === "string" && a.description.trim() ? a.description.trim() : undefined;
  return { analysis: { cube: cubeId, query: q.query, chart, ...(title ? { title } : {}), ...(description ? { description } : {}) } };
}

/** Parses the model answer (fence-tolerant) and validates it, or collects German errors. */
function interpretAnswer(raw: string): Interpretation {
  let obj: unknown;
  try {
    obj = parseJsonObject(raw);
  } catch (e) {
    return { ok: false, errors: [`Die Antwort ist kein gültiges JSON-Objekt (${e instanceof Error ? e.message : String(e)}).`] };
  }
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) {
    return { ok: false, errors: ['Die Antwort muss ein JSON-Objekt mit dem Feld "reply" sein.'] };
  }

  const o = obj as Record<string, unknown>;
  const reply = typeof o.reply === "string" ? o.reply.trim() : "";
  const errors: string[] = [];
  if (!reply) errors.push('Das Feld "reply" fehlt oder ist leer (Antwort auf Deutsch).');

  let analysis: AnyAnalysis | undefined;
  if (o.analysis != null) {
    if (typeof o.analysis !== "object" || o.analysis === null || Array.isArray(o.analysis)) {
      errors.push('Das Feld "analysis" muss ein Objekt mit cube, query und chart sein (oder null für eine reine Antwort).');
    } else {
      const v = validateAnalysis(o.analysis as Record<string, unknown>);
      if (v.analysis) analysis = v.analysis;
      else errors.push(`Die Analyse ist ungültig: ${v.error}`);
    }
  }

  if (errors.length) return { ok: false, errors };
  return { ok: true, reply, ...(analysis ? { analysis } : {}) };
}

/** The repair failed too: still hand out a readable German answer, but never an analysis. */
function fallbackReply(raw: string): string {
  try {
    const o = parseJsonObject(raw) as Record<string, unknown>;
    if (typeof o.reply === "string" && o.reply.trim()) return o.reply.trim();
  } catch {
    // not JSON – use the raw text
  }
  const t = raw.trim();
  return t.length ? t.slice(0, 4000) : "Ich konnte die Anfrage gerade nicht verarbeiten.";
}

/**
 * Runs the chat against the LLM: `runAgent` (model `LLM_MODEL_REPORTS`,
 * reasoning `LLM_REASONING_REPORTS`, JSON mode) with the vocabulary system
 * prompt and the conversation; on an invalid answer exactly one repair
 * attempt with the German validation errors, then a chat-only result.
 */
export async function runAiChat(o: {
  /** System prompt with the cube vocabulary (see `prompt.ts`). */
  system: string;
  /** The conversation, last message from the user. */
  messages: AiChatMessage[];
  /** The current analysis of the report (when a slug was given and parseable). */
  current?: AnyAnalysis | null;
}): Promise<AiChatResult> {
  const cfg = getConfig();
  const chat = await getChatConnection();
  const tools = createReportAiTools();
  const agent = (prompt: string) => ({
    model: cfg.LLM_MODEL_REPORTS,
    connection: { baseUrl: chat.baseUrl, apiKey: chat.apiKey },
    reasoning: cfg.LLM_REASONING_REPORTS,
    system: o.system,
    prompt,
    tools,
    json: true,
  });

  try {
    const base = conversationPrompt(o.messages, o.current);
    let raw = await runAgent(agent(base));
    let out = interpretAnswer(raw);
    if (!out.ok) {
      // Exactly one repair attempt – the German validation errors go back to the model.
      raw = await runAgent(
        agent(
          `${base}\n\nDeine letzte Antwort war ungültig:\n${out.errors.join("\n")}\n\nAntworte erneut mit genau einem gültigen JSON-Objekt im Format {"reply": "…", "analysis": …}.`,
        ),
      );
      out = interpretAnswer(raw);
      if (!out.ok) return { reply: fallbackReply(raw) };
    }
    return { reply: out.reply, ...(out.analysis ? { analysis: out.analysis } : {}) };
  } finally {
    await tools.close();
  }
}
