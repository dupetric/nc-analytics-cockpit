import { NextResponse, type NextRequest } from "next/server";
import { getUser } from "@/lib/auth";
import { isAdmin } from "@/lib/roles";
import { loadTheme, saveTheme } from "@/lib/theme-config";
import { THEME_DEFAULTS, type ThemeColorKey } from "@/lib/theme-tokens";

export const dynamic = "force-dynamic";

async function forbidden(): Promise<boolean> {
  const user = await getUser();
  return !user || !isAdmin(user.role);
}

const KEY_LABEL: Record<ThemeColorKey, string> = {
  bg: "Seitenhintergrund",
  panel: "Flächen (Cards)",
  link: "Primärfarbe (Aktionen/Links)",
  accent: "Hervorhebung",
  lime: "Highlight (ok)",
};

export async function GET() {
  if (await forbidden()) return NextResponse.json({ error: "Kein Zugriff" }, { status: 403 });
  const theme = await loadTheme();
  return NextResponse.json({ theme, defaults: THEME_DEFAULTS, labels: KEY_LABEL });
}

export async function PUT(req: NextRequest) {
  if (await forbidden()) return NextResponse.json({ error: "Kein Zugriff" }, { status: 403 });
  try {
    const body = (await req.json().catch(() => null)) as Partial<Record<"light" | "dark", Partial<ThemeColorsValue>>> | null;
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "Ungültige Anfrage" }, { status: 400 });
    }
    await saveTheme(body);
    return NextResponse.json({ theme: await loadTheme(), defaults: THEME_DEFAULTS, labels: KEY_LABEL });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Ungültige Anfrage" }, { status: 400 });
  }
}

type ThemeColorsValue = Partial<Record<ThemeColorKey, string | undefined>>;
