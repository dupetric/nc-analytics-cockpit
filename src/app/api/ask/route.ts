import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { ask } from "@/lib/ask";
import { getUser } from "@/lib/auth";
import { RANGES } from "@/lib/report/schema";
import { allowedScopes, SCOPES } from "@/lib/teams";

export const runtime = "nodejs";
export const maxDuration = 300;

const bodySchema = z.object({
  question: z.string().trim().min(3).max(500),
  team: z.enum(SCOPES),
  range: z.enum(RANGES).default("day"),
  queue: z.string().max(80).optional(),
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

export async function POST(req: NextRequest) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Nicht angemeldet" }, { status: 401 });

  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Ungültige Anfrage" }, { status: 400 });
  const input = parsed.data;

  if (!allowedScopes(user.teams).includes(input.team)) {
    return NextResponse.json({ error: "Kein Zugriff auf dieses Team" }, { status: 403 });
  }
  if (rateLimited(user.sub)) {
    return NextResponse.json({ error: "Zu viele Fragen – bitte in ein paar Minuten erneut versuchen" }, { status: 429 });
  }

  console.info(JSON.stringify({ event: "ask", sub: user.sub, team: input.team, question: input.question }));
  try {
    return NextResponse.json(await ask(user, input));
  } catch (err) {
    console.error(JSON.stringify({ event: "ask_failed", sub: user.sub, error: String(err) }));
    return NextResponse.json({ error: "Die Frage konnte gerade nicht beantwortet werden." }, { status: 502 });
  }
}
