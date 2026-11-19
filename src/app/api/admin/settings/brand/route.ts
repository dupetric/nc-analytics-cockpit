import { NextResponse, type NextRequest } from "next/server";
import { getUser } from "@/lib/auth";
import { isAdmin } from "@/lib/roles";
import { loadBrand, saveBrand, type Brand } from "@/lib/brand";

export const dynamic = "force-dynamic";

async function forbidden(): Promise<boolean> {
  const user = await getUser();
  return !user || !isAdmin(user.role);
}

function validate(input: unknown): Brand {
  const v = (input ?? {}) as Partial<Brand>;
  const name = typeof v.name === "string" ? v.name.trim() : "";
  if (!name) throw new Error("Name darf nicht leer sein.");
  const logo = typeof v.logo === "string" && v.logo.trim().startsWith("/") ? v.logo.trim() : "/logo.svg";
  let repoUrl: string | undefined;
  if (typeof v.repoUrl === "string" && v.repoUrl.trim()) {
    try {
      const url = new URL(v.repoUrl.trim());
      if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error();
      repoUrl = url.toString();
    } catch {
      throw new Error("BRAND_REPO_URL muss eine gültige http(s)-URL sein.");
    }
  }
  return {
    name,
    sub: typeof v.sub === "string" ? v.sub.trim() : "",
    description: typeof v.description === "string" ? v.description.trim() : "",
    logo,
    repoUrl,
  };
}

export async function GET() {
  if (await forbidden()) return NextResponse.json({ error: "Kein Zugriff" }, { status: 403 });
  return NextResponse.json(await loadBrand());
}

export async function PUT(req: NextRequest) {
  if (await forbidden()) return NextResponse.json({ error: "Kein Zugriff" }, { status: 403 });
  try {
    const brand = validate(await req.json().catch(() => null));
    await saveBrand(brand);
    return NextResponse.json(await loadBrand());
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Ungültige Anfrage" }, { status: 400 });
  }
}
