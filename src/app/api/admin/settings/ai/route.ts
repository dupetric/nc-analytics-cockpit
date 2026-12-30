import { NextResponse, type NextRequest } from "next/server";
import { recordAudit } from "@/lib/audit";
import { getUser } from "@/lib/auth";
import { isAdmin } from "@/lib/roles";
import { loadAiConfig, saveAiConfig } from "@/lib/ai-config";
import { AI_KINDS, API_KEY_MASK, type AiConfig } from "@/lib/ai-types";

export const dynamic = "force-dynamic";

async function requireAdmin() {
  const user = await getUser();
  return user && isAdmin(user.role) ? user : null;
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
  if (!(await requireAdmin())) return NextResponse.json({ error: "Kein Zugriff" }, { status: 403 });
  const config = await loadAiConfig();
  // API-Key maskieren – der echte Wert existiert nur serverseitig (Laufzeit).
  return NextResponse.json({
    ...config,
    providers: config.providers.map((p) => ({ ...p, apiKey: p.apiKey ? API_KEY_MASK : undefined })),
  });
}

export async function PUT(req: NextRequest) {
  const admin = await requireAdmin();
  if (!admin) return NextResponse.json({ error: "Kein Zugriff" }, { status: 403 });
  try {
    const input = validate(await req.json().catch(() => null));
    const existing = await loadAiConfig();
    const existingKeys = new Map(existing.providers.map((p) => [p.id, p.apiKey]));

    const merged: AiConfig = {
      ...input,
      providers: input.providers.map((p) => {
        const stored = existingKeys.get(p.id);
        // Leer oder Masken-Sentinel → vorhandenen (verschlüsselten) Key behalten.
        const apiKey = p.apiKey !== undefined && p.apiKey !== "" && p.apiKey !== API_KEY_MASK ? p.apiKey : stored;
        return { ...p, apiKey };
      }),
    };

    await saveAiConfig(merged);
    await recordAudit({
      actorSub: admin.sub,
      actorName: admin.name,
      action: "admin.settings.ai.update",
      targetType: "settings",
      targetId: "ai",
      outcome: "ok",
      meta: {
        providerCount: merged.providers.length,
        chatModel: merged.assignments.chat?.model ?? null,
      },
    });
    // Antwort wieder maskiert.
    const config = await loadAiConfig();
    return NextResponse.json({
      ...config,
      providers: config.providers.map((p) => ({ ...p, apiKey: p.apiKey ? API_KEY_MASK : undefined })),
    });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Ungültige Anfrage" }, { status: 400 });
  }
}
