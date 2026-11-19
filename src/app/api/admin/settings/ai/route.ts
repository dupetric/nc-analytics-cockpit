import { NextResponse, type NextRequest } from "next/server";
import { getUser } from "@/lib/auth";
import { isAdmin } from "@/lib/roles";
import { loadAiConfig, saveAiConfig, AI_KINDS, type AiConfig } from "@/lib/ai-config";

export const dynamic = "force-dynamic";

async function forbidden(): Promise<boolean> {
  const user = await getUser();
  return !user || !isAdmin(user.role);
}

function httpUrl(v: unknown): string | undefined {
  if (typeof v !== "string" || !v.trim()) return undefined;
  const t = v.trim();
  try {
    const u = new URL(t);
    if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
    return t;
  } catch {
    return undefined;
  }
}

function validate(input: unknown): AiConfig {
  const raw = (input ?? {}) as Partial<AiConfig>;
  const providers = (Array.isArray(raw.providers) ? raw.providers : [])
    .filter((p): p is NonNullable<AiConfig["providers"]>[number] => !!p && typeof p === "object")
    .map((p) => ({
      id: typeof p.id === "string" && p.id ? p.id : `p_${Math.random().toString(36).slice(2, 10)}`,
      name: typeof p.name === "string" ? p.name.trim() || "Anbieter" : "Anbieter",
      kind: (AI_KINDS as readonly string[]).includes((p as { kind?: string }).kind ?? "")
        ? ((p as { kind: string }).kind as AiConfig["providers"][number]["kind"])
        : "custom",
      baseUrl: httpUrl((p as { baseUrl?: unknown }).baseUrl),
      apiKey: typeof (p as { apiKey?: unknown }).apiKey === "string" ? (p as { apiKey: string }).apiKey.trim() || undefined : undefined,
    }));
  const ids = new Set(providers.map((p) => p.id));
  const assignments: AiConfig["assignments"] = {};
  for (const task of ["chat", "image", "embeddings", "speech"] as const) {
    const a = (raw.assignments?.[task] ?? {}) as { providerId?: unknown; model?: unknown };
    if (typeof a.providerId === "string" && ids.has(a.providerId)) {
      assignments[task] = { providerId: a.providerId, model: typeof a.model === "string" ? a.model.trim() : "" };
    }
  }
  return { providers, assignments };
}

export async function GET() {
  if (await forbidden()) return NextResponse.json({ error: "Kein Zugriff" }, { status: 403 });
  return NextResponse.json(await loadAiConfig());
}

export async function PUT(req: NextRequest) {
  if (await forbidden()) return NextResponse.json({ error: "Kein Zugriff" }, { status: 403 });
  try {
    const config = validate(await req.json().catch(() => null));
    await saveAiConfig(config);
    return NextResponse.json(await loadAiConfig());
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Ungültige Anfrage" }, { status: 400 });
  }
}
