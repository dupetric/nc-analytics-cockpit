import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getUser } from "@/lib/auth";
import { loadBrand } from "@/lib/brand";
import { CUBES } from "@/lib/cube/cubes";
import { ensureCubes } from "@/lib/cube/definition-store";
import { canEditReportsIn, isAdmin } from "@/lib/roles";
import { buildSystemPrompt } from "@/lib/report/ai/prompt";
import { runAiChat } from "@/lib/report/ai/generate";
import { anyAnalysisFromMdx } from "@/lib/report/editor/builder/spec";
import { loadReportDefinition, type EditorReportDef } from "@/lib/report/editor/store";

export const runtime = "nodejs";
export const maxDuration = 300;

const messageSchema = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.string().min(1).max(4000),
});

const bodySchema = z.object({
  messages: z
    .array(messageSchema)
    .min(1)
    .max(30)
    .refine((m) => m.length > 0 && m[m.length - 1].role === "user", {
      message: 'Die letzte Nachricht muss vom Nutzer (role "user") stammen.',
    }),
  slug: z.string().min(1).max(100).optional(),
});

// Simple per-user limit; enough for a handful of team leads on one instance.
const WINDOW_MS = 10 * 60_000;
const MAX_PER_WINDOW = 30;
const hits = new Map<string, number[]>();

function rateLimited(sub: string): boolean {
  const now = Date.now();
  const recent = (hits.get(sub) ?? []).filter((t) => now - t < WINDOW_MS);
  recent.push(now);
  hits.set(sub, recent);
  return recent.length > MAX_PER_WINDOW;
}

/**
 * Multi-turn AI chat for the report builder (POST /api/reports/ai-chat).
 * The answer is German text plus – when the report was (re)generated – a
 * validated QueryCube analysis. Check order: auth → body → editable team →
 * slug (404/403) → rate limit → cubes + prompt → LLM.
 */
export async function POST(req: NextRequest) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Nicht angemeldet" }, { status: 401 });

  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Ungültige Anfrage" }, { status: 400 });
  const input = parsed.data;

  if (!isAdmin(user.role) && !user.teams.some((t) => canEditReportsIn(user, t))) {
    return NextResponse.json({ error: "Kein Team, für das du Reports bearbeiten darfst." }, { status: 403 });
  }

  let def: EditorReportDef | null = null;
  if (input.slug) {
    def = await loadReportDefinition(input.slug);
    if (!def) return NextResponse.json({ error: "Report nicht gefunden." }, { status: 404 });
    if (!canEditReportsIn(user, def.team)) {
      return NextResponse.json({ error: "Keine Berechtigung für diesen Report." }, { status: 403 });
    }
  }

  if (rateLimited(user.sub)) {
    return NextResponse.json({ error: "Zu viele Anfragen – bitte in ein paar Minuten erneut versuchen" }, { status: 429 });
  }

  // Registered cubes (stored definitions) + the vocabulary system prompt.
  const [, brand] = await Promise.all([ensureCubes(), loadBrand()]);
  const system = buildSystemPrompt(CUBES, brand.name);
  // The current analysis of the report, when the slug's MDX is one the builder can show.
  const current = def ? anyAnalysisFromMdx(def.mdx) : null;

  console.info(JSON.stringify({ event: "ai_chat", sub: user.sub, slug: input.slug ?? null, messages: input.messages.length }));

  try {
    return NextResponse.json(await runAiChat({ system, messages: input.messages, current }));
  } catch (err) {
    console.error(JSON.stringify({ event: "ai_chat_failed", sub: user.sub, slug: input.slug ?? null, error: String(err) }));
    return NextResponse.json({ error: "Die Anfrage konnte gerade nicht beantwortet werden." }, { status: 502 });
  }
}
